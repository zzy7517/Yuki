import { describe, expect, it } from "vitest";
import {
  base64EncodedLength,
  REMOTE_MAX_FRAME_BYTES,
} from "../src/runtime-inventory";
import {
  BROWSER_DEFAULT_PROFILE,
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_ERROR_CODES,
  BROWSER_HOST_ACTIONS,
  BROWSER_HOST_COMMAND_EVENT_NAME,
  BROWSER_MAX_FRAME_BYTES,
  BROWSER_MAX_URL_LENGTH,
  OPERATION_ACTIONS,
  BROWSER_STREAM_ACK_WINDOW,
  BROWSER_WORKSPACE_ACTIONS,
  browserEventTarget,
  browserHostCommandTarget,
  fitsBrowserFrameData,
  fitsBrowserViewport,
  isAllowedBrowserUrl,
  isValidBrowserProfileName,
  isValidLoopbackPort,
  resolveBrowserProfile,
  WORKSPACE_BROWSER_EVENT_NAMES,
  type BrowserBackendMode,
  type BrowserControlAction,
  type BrowserControlState,
  type BrowserHostArgs,
  type BrowserHostCommandEvent,
  type BrowserNodeKind,
  type BrowserNodeView,
  type OperationCall,
  type BrowserTabState,
  type OperationArgsOf,
  type OperationResultOf,
  type WorkspaceBrowserEvent,
  type WorkspaceBrowserEventKind,
} from "../src/index";

function makeJpegBase64(totalBytes: number): string {
  return Buffer.concat([
    Buffer.from([255, 216, 255]),
    Buffer.alloc(totalBytes - 3, 65),
  ]).toString("base64");
}

describe("embedded browser wire contracts", () => {
  it("declares all taskWorkspace browser and browserHost actions with exact arg/result contracts", () => {
    expect(BROWSER_WORKSPACE_ACTIONS).toEqual([
      "browserNodes",
      "browserList",
      "browserOpen",
      "browserClose",
      "browserAttach",
      "browserDetach",
      "browserFrameAck",
      "browserNavigate",
      "browserInput",
      "browserControl",
      "browserConsole",
    ]);
    expect(BROWSER_HOST_ACTIONS).toEqual(["register", "unregister", "reply"]);
    expect(
      OPERATION_ACTIONS.taskWorkspace.filter((action) =>
        action.startsWith("browser"),
      ),
    ).toEqual(BROWSER_WORKSPACE_ACTIONS);
    expect(OPERATION_ACTIONS.browserHost).toBe(BROWSER_HOST_ACTIONS);
    expect(WORKSPACE_BROWSER_EVENT_NAMES).toEqual([
      "frame",
      "state",
      "dialog",
      "selectPopup",
      "download",
      "closed",
    ]);
    expect(BROWSER_HOST_COMMAND_EVENT_NAME).toBe("command");
    expect(BROWSER_ERROR_CODES.length).toBeGreaterThanOrEqual(8);

    const openCall = {
      op: "call",
      target: "taskWorkspace",
      action: "browserOpen",
      requestId: "b-1",
      args: {
        taskId: "t-1",
        directoryId: "d-1",
        url: "https://example.com",
        node: "workspace",
        mode: "attach",
        attachPort: 9222,
        profile: { kind: "named", name: "default" },
        viewport: BROWSER_DEFAULT_VIEWPORT,
      },
    } satisfies OperationCall<"taskWorkspace">;
    const openResult: OperationResultOf<"taskWorkspace", "browserOpen"> = {
      browser: {
        browserId: "br-1",
        nodeId: "host-local",
        nodeKind: "host",
        nodeLabel: "dev",
        machineId: "m-1",
        mode: "managed",
        profile: { kind: "named", name: "default" },
        open: true,
        url: "https://example.com",
        title: "Example",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        control: "agent",
        secretTaint: false,
        activeAgentLabel: "worker-1",
        consoleErrorCount: 0,
        viewport: BROWSER_DEFAULT_VIEWPORT,
        viewerCount: 0,
        startedAt: 1000,
        updatedAt: 1000,
      },
    };
    const attachArgs: OperationArgsOf<"taskWorkspace", "browserAttach"> = {
      conversationId: "c-1",
      browserId: "br-1",
      viewerId: "v-1",
      viewport: { width: 1440, height: 900, dpr: 2 },
      quality: 75,
    };
    const attachResult: OperationResultOf<"taskWorkspace", "browserAttach"> = {
      browser: openResult.browser,
      lastSeq: 0,
      maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
      ackWindow: BROWSER_STREAM_ACK_WINDOW,
    };
    const ackArgs: OperationArgsOf<"taskWorkspace", "browserFrameAck"> = {
      conversationId: "c-1",
      browserId: "br-1",
      viewerId: "v-1",
      seq: 12,
    };
    const navArgs: OperationArgsOf<"taskWorkspace", "browserNavigate"> = {
      taskId: "t-1",
      browserId: "br-1",
      action: { kind: "reload", ignoreCache: true },
    };
    const inputArgs: OperationArgsOf<"taskWorkspace", "browserInput"> = {
      taskId: "t-1",
      browserId: "br-1",
      event: { kind: "insertText", text: "你好" },
    };
    const taintAction: BrowserControlAction = {
      kind: "secretTaint",
      enabled: true,
    };
    const controls: BrowserControlAction[] = [
      { kind: "takeover" },
      { kind: "release" },
      taintAction,
    ];
    const controlArgs: OperationArgsOf<"taskWorkspace", "browserControl"> = {
      taskId: "t-1",
      browserId: "br-1",
      action: taintAction,
    };

    expect(controls).toHaveLength(3);
    expect(openCall.args.taskId).toBe("t-1");
    expect(openResult.browser.activeAgentLabel).toBe("worker-1");
    expect(attachArgs.viewport.dpr).toBe(2);
    expect(attachResult.ackWindow).toBe(1);
    expect(ackArgs.seq).toBe(12);
    expect(navArgs.action.kind).toBe("reload");
    expect(inputArgs.event.kind).toBe("insertText");
    expect(controlArgs.action.kind).toBe("secretTaint");
  });

  it("enforces WorkspaceTarget binding, coupled control/secretTaint states, and Args<A> key parity", () => {
    const validByTask: OperationArgsOf<"taskWorkspace", "browserList"> = {
      taskId: "t-1",
      directoryId: "d-1",
    };
    const validByConv: OperationArgsOf<"taskWorkspace", "browserNodes"> = {
      conversationId: "c-1",
      refresh: true,
    };
    // @ts-expect-error WorkspaceTarget never allows naming both taskId and conversationId.
    const bothOwners: OperationArgsOf<"taskWorkspace", "browserList"> = {
      taskId: "t-1",
      conversationId: "c-1",
    };
    const badPath: OperationArgsOf<"taskWorkspace", "browserOpen"> = {
      taskId: "t-1",
      // @ts-expect-error Wire browserOpen never accepts a client filesystem path or cwd.
      cwd: "/tmp/arbitrary",
    };
    const badProfile: OperationArgsOf<"taskWorkspace", "browserOpen"> = {
      taskId: "t-1",
      profile: {
        kind: "named",
        // @ts-expect-error Profile specs never accept raw userDataDir paths over the wire.
        userDataDir: "/etc/passwd",
      },
    };

    // Illegal control/secretTaint combinations are rejected at compile time.
    const baseState = {
      browserId: "br-1",
      url: "https://example.com",
      title: "Example",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      consoleErrorCount: 0,
      viewport: BROWSER_DEFAULT_VIEWPORT,
      viewerCount: 0,
      updatedAt: 1,
    };
    // @ts-expect-error Idle tabs cannot have secretTaint: true.
    const badTaintOnIdle: BrowserTabState = {
      ...baseState,
      control: "idle",
      secretTaint: true,
    };
    // @ts-expect-error secretTaint control state requires secretTaint: true.
    const badUntaintedSecret: BrowserTabState = {
      ...baseState,
      control: "secretTaint",
      secretTaint: false,
    };

    // Every branch of BrowserHostArgs["reply"] preserves keys for `packages/host-core/src/args.ts` `Args<A>`.
    type ReplyKey = keyof BrowserHostArgs["reply"];
    const replyKeys: Record<ReplyKey, true> = {
      kind: true,
      nodeId: true,
      commandId: true,
      ok: true,
      result: true,
      error: true,
      event: true,
    };

    expect(validByTask.taskId).toBe("t-1");
    expect(validByConv.conversationId).toBe("c-1");
    expect(bothOwners).toHaveProperty("conversationId");
    expect(badPath).toHaveProperty("cwd");
    expect(badProfile).toHaveProperty("profile");
    expect(badTaintOnIdle.control).toBe("idle");
    expect(badUntaintedSecret.control).toBe("secretTaint");
    expect(new Set(Object.keys(replyKeys))).toEqual(
      new Set([
        "kind",
        "nodeId",
        "commandId",
        "ok",
        "result",
        "error",
        "event",
      ]),
    );
  });

  it("covers browserHost Scenario B reverse registration, command events, and replies", () => {
    const registerCall = {
      op: "call",
      target: "browserHost",
      action: "register",
      requestId: "bh-1",
      args: {
        label: "MacBook-Pro-96 (Desktop)",
        platform: "darwin",
        arch: "arm64",
        defaultMode: "attach",
        supportedModes: ["managed", "attach"],
        browserVersion: "Chrome 136.0",
        capabilities: {
          managed: true,
          attach: true,
          headless: true,
          persistentProfiles: true,
          maxTabs: 8,
          maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
        },
      },
    } satisfies OperationCall<"browserHost">;
    const registerResult: OperationResultOf<"browserHost", "register"> = {
      nodeId: "client-mac-1",
      commandTarget: browserHostCommandTarget("client-mac-1"),
      maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
      ackWindow: BROWSER_STREAM_ACK_WINDOW,
    };
    const reverseCmd: BrowserHostCommandEvent = {
      nodeId: "client-mac-1",
      commandId: "cmd-42",
      issuedAt: 2000,
      command: {
        kind: "open",
        scope: "scope-abc",
        url: "https://internal.corp.example",
        mode: "attach",
        attachPort: 9222,
        profile: { kind: "named", name: "default" },
      },
    };
    const resultReply: OperationArgsOf<"browserHost", "reply"> = {
      kind: "result",
      nodeId: "client-mac-1",
      commandId: "cmd-42",
      ok: true,
      result: {
        kind: "open",
        browserId: "br-mac-1",
        mode: "attach",
        profile: { kind: "named", name: "default" },
        startedAt: 2001,
        state: {
          browserId: "br-mac-1",
          url: "https://internal.corp.example",
          title: "Corp Portal",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          control: "idle",
          secretTaint: false,
          consoleErrorCount: 0,
          viewport: BROWSER_DEFAULT_VIEWPORT,
          viewerCount: 0,
          updatedAt: 2001,
        },
      },
    };
    const frameReply: OperationArgsOf<"browserHost", "reply"> = {
      kind: "event",
      nodeId: "client-mac-1",
      event: {
        kind: "frame",
        browserId: "br-mac-1",
        viewerId: "viewer-1",
        seq: 1,
        jpegBase64: Buffer.concat([
          Buffer.from([255, 216, 255]),
          Buffer.alloc(29, 65),
        ]).toString("base64"),
        width: 1280,
        height: 800,
        timestamp: 2002,
      },
    };
    const unregisterArgs: OperationArgsOf<"browserHost", "unregister"> = {
      nodeId: "client-mac-1",
      reason: "app_quitting",
    };

    expect(registerCall.args.supportedModes).toEqual(["managed", "attach"]);
    expect(registerResult.commandTarget).toBe(
      "browserHost.commands.client-mac-1",
    );
    expect(registerResult.ackWindow).toBe(1);
    expect(reverseCmd.command.kind).toBe("open");
    expect(resultReply.kind).toBe("result");
    expect(frameReply.kind).toBe("event");
    expect(unregisterArgs.nodeId).toBe("client-mac-1");
  });

  it("models all subscription events on taskWorkspace.browsers.<browserId>, node kinds, and control states", () => {
    expect(browserEventTarget("br-99")).toBe("taskWorkspace.browsers.br-99");

    const nodeKinds: Record<BrowserNodeKind, true> = {
      host: true,
      ssh: true,
      client: true,
    };
    const backendModes: Record<BrowserBackendMode, true> = {
      managed: true,
      attach: true,
    };
    const controlStates: Record<BrowserControlState, true> = {
      idle: true,
      agent: true,
      human: true,
      secretTaint: true,
    };
    expect(new Set(Object.keys(nodeKinds))).toEqual(
      new Set(["client", "host", "ssh"]),
    );
    expect(new Set(Object.keys(backendModes))).toEqual(
      new Set(["attach", "managed"]),
    );
    expect(new Set(Object.keys(controlStates))).toEqual(
      new Set(["agent", "human", "idle", "secretTaint"]),
    );

    const nodeView: BrowserNodeView = {
      nodeId: "ssh-mac",
      kind: "ssh",
      label: "MacBook-Pro-96",
      machineId: "m-mac",
      platform: "darwin",
      arch: "arm64",
      status: "ready",
      isWorkspaceDefault: false,
      defaultMode: "attach",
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
    };
    expect(nodeView.kind).toBe("ssh");

    const events: WorkspaceBrowserEvent[] = [
      {
        kind: "frame",
        browserId: "br-99",
        viewerId: "viewer-a",
        seq: 1,
        jpegBase64: Buffer.concat([
          Buffer.from([255, 216, 255]),
          Buffer.alloc(29, 65),
        ]).toString("base64"),
        width: 1280,
        height: 800,
        cursor: "pointer",
        timestamp: 100,
      },
      {
        kind: "state",
        state: {
          browserId: "br-99",
          url: "https://example.com/login",
          title: "Sign in",
          loading: false,
          canGoBack: true,
          canGoForward: false,
          control: "secretTaint",
          secretTaint: true,
          consoleErrorCount: 0,
          viewport: BROWSER_DEFAULT_VIEWPORT,
          viewerCount: 1,
          updatedAt: 101,
        },
      },
      {
        kind: "dialog",
        browserId: "br-99",
        dialogId: "dlg-1",
        dialogType: "confirm",
        message: "Leave page?",
      },
      {
        kind: "selectPopup",
        browserId: "br-99",
        popupId: "pop-1",
        bounds: { x: 20, y: 40, width: 180, height: 32 },
        multiple: false,
        options: [
          { index: 0, label: "Option A", selected: true },
          { index: 1, label: "Option B" },
        ],
      },
      {
        kind: "closed",
        browserId: "br-99",
        reason: "user_closed",
      },
    ];
    const eventKinds: WorkspaceBrowserEventKind[] = events.map((e) => e.kind);
    expect(eventKinds).toEqual([
      "frame",
      "state",
      "dialog",
      "selectPopup",
      "closed",
    ]);
  });

  it("resolves default/named/incognito profiles and rejects path-traversal or malformed profile names", () => {
    expect(BROWSER_DEFAULT_PROFILE).toBe("default");
    expect(resolveBrowserProfile(undefined)).toEqual({
      kind: "named",
      name: "default",
    });
    expect(resolveBrowserProfile({ kind: "named" })).toEqual({
      kind: "named",
      name: "default",
    });
    expect(resolveBrowserProfile({ kind: "named", name: "work-1_a" })).toEqual({
      kind: "named",
      name: "work-1_a",
    });
    expect(
      resolveBrowserProfile({ kind: "named", name: "a".repeat(64) }),
    ).toEqual({
      kind: "named",
      name: "a".repeat(64),
    });
    expect(resolveBrowserProfile({ kind: "incognito" })).toEqual({
      kind: "incognito",
    });

    for (const malicious of [
      "",
      "   ",
      " work ",
      "../.ssh",
      "../../etc/passwd",
      "/etc/passwd",
      "a/b",
      String.raw`a\b`,
      ".hidden",
      "-leading-dash",
      "name\0null",
      "a".repeat(65),
    ]) {
      expect(isValidBrowserProfileName(malicious)).toBe(false);
      expect(resolveBrowserProfile({ kind: "named", name: malicious })).toBe(
        null,
      );
    }

    // Loopback attach port validation.
    for (const okPort of [1, 9222, 65_535]) {
      expect(isValidLoopbackPort(okPort)).toBe(true);
    }
    for (const badPort of [
      0,
      -1,
      65_536,
      9222.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(isValidLoopbackPort(badPort)).toBe(false);
    }
  });

  it("enforces exact frame budget, viewport physical pixel ceiling, and strict EMBRACE URL allowlist", () => {
    expect(BROWSER_STREAM_ACK_WINDOW).toBe(1);
    const envelopeAllowance = 64 * 1024;
    expect(
      base64EncodedLength(BROWSER_MAX_FRAME_BYTES) + envelopeAllowance,
    ).toBeLessThan(REMOTE_MAX_FRAME_BYTES / 8);

    // Exact inclusive bounds: 16 bytes (min) and BROWSER_MAX_FRAME_BYTES (exact max).
    expect(fitsBrowserFrameData(makeJpegBase64(16))).toBe(true);
    expect(fitsBrowserFrameData(makeJpegBase64(BROWSER_MAX_FRAME_BYTES))).toBe(
      true,
    );
    // Out-of-bounds, truncated, malformed, non-JPEG, and non-string runtime payloads are rejected.
    expect(fitsBrowserFrameData(makeJpegBase64(15))).toBe(false);
    expect(fitsBrowserFrameData("/9j/")).toBe(false);
    expect(
      fitsBrowserFrameData(makeJpegBase64(BROWSER_MAX_FRAME_BYTES + 1)),
    ).toBe(false);
    expect(fitsBrowserFrameData("")).toBe(false);
    expect(fitsBrowserFrameData("/9j/AAAAA")).toBe(false);
    expect(fitsBrowserFrameData("iVBORw0KGgoAAAAAAAAAAAAAAAAAAAAA")).toBe(
      false,
    );
    expect(fitsBrowserFrameData("/9j/not-base64!!!!")).toBe(false);
    expect(fitsBrowserFrameData(makeJpegBase64(32), 0)).toBe(false);
    expect(
      fitsBrowserFrameData(makeJpegBase64(32), BROWSER_MAX_FRAME_BYTES + 1),
    ).toBe(false);
    for (const nonString of [null, undefined, 123, { data: "/9j/" }, []]) {
      expect(fitsBrowserFrameData(nonString)).toBe(false);
    }

    // Viewport inclusive boundaries and physical pixel cap (16MP).
    for (const okViewport of [
      { width: 64, height: 64, dpr: 0.25 },
      { width: 1280, height: 800, dpr: 2 },
      { width: 4096, height: 4096, dpr: 1 },
      { width: 1024, height: 1024, dpr: 4 },
    ]) {
      expect(fitsBrowserViewport(okViewport)).toBe(true);
    }
    for (const badViewport of [
      { width: 63, height: 800, dpr: 1 },
      { width: 4097, height: 800, dpr: 1 },
      { width: 800, height: 63, dpr: 1 },
      { width: 800, height: 4097, dpr: 1 },
      { width: 800.5, height: 600, dpr: 1 },
      { width: 800, height: 600.5, dpr: 1 },
      { width: 800, height: 600, dpr: 0 },
      { width: 800, height: 600, dpr: 0.24 },
      { width: 800, height: 600, dpr: 1e-9 },
      { width: 800, height: 600, dpr: 4.1 },
      { width: 800, height: 600, dpr: Number.NaN },
      { width: 800, height: 600, dpr: Number.POSITIVE_INFINITY },
      { width: 4096, height: 4096, dpr: 2 },
    ]) {
      expect(fitsBrowserViewport(badViewport)).toBe(false);
    }

    // Strict EMBRACE URL allowlist.
    for (const ok of [
      "http://127.0.0.1:3000/dashboard",
      "https://github.com/org/repo?tab=1",
      "about:blank",
    ]) {
      expect(isAllowedBrowserUrl(ok)).toBe(true);
    }
    for (const denied of [
      "",
      " https://example.com",
      "https://example.com ",
      " about:blank ",
      "http://user:pass@example.com/path",
      "https://token@example.com/path",
      "http:example.com",
      "https:example.com",
      "file:///etc/passwd",
      "chrome://settings",
      "chrome-extension://abcdef/index.html",
      ["javascript", "alert(1)"].join(":"),
      "data:text/html,<script>alert(1)</script>",
      "about:srcdoc",
      "https://example.com/\nheader",
      "https://example.com/\0null",
      `https://example.com/${"a".repeat(BROWSER_MAX_URL_LENGTH)}`,
      "not a url",
    ]) {
      expect(isAllowedBrowserUrl(denied)).toBe(false);
    }
  });
});
