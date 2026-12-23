import { describe, expect, it } from "vitest";
import {
  base64EncodedLength,
  REMOTE_MAX_FRAME_BYTES,
} from "../src/runtime-inventory";
import {
  BROWSER_DEFAULT_PROFILE,
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_HOST_ACTIONS,
  BROWSER_MAX_FRAME_BYTES,
  BROWSER_MAX_IN_FLIGHT_FRAMES,
  BROWSER_OPERATION_ACTIONS,
  BROWSER_WORKSPACE_ACTIONS,
  browserEventTarget,
  browserHostCommandTarget,
  fitsBrowserFrameData,
  fitsBrowserViewport,
  isAllowedBrowserUrl,
  resolveBrowserProfile,
  type BrowserBackendMode,
  type BrowserControlAction,
  type BrowserControlState,
  type BrowserHostCommandEvent,
  type BrowserNodeKind,
  type BrowserNodeView,
  type BrowserOperationCall,
  type OperationArgsOf,
  type OperationResultOf,
  type WorkspaceBrowserEvent,
  type WorkspaceBrowserEventKind,
} from "../src/index";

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
    ]);
    expect(BROWSER_HOST_ACTIONS).toEqual(["register", "unregister", "reply"]);
    expect(BROWSER_OPERATION_ACTIONS.taskWorkspace).toBe(
      BROWSER_WORKSPACE_ACTIONS,
    );
    expect(BROWSER_OPERATION_ACTIONS.browserHost).toBe(BROWSER_HOST_ACTIONS);

    const openCall: BrowserOperationCall<"taskWorkspace"> = {
      op: "call",
      target: "taskWorkspace",
      action: "browserOpen",
      requestId: "b-1",
      args: {
        taskId: "t-1",
        directoryId: "d-1",
        url: "https://example.com",
        node: "workspace",
        mode: "managed",
        profile: { kind: "named", name: "default" },
        viewport: BROWSER_DEFAULT_VIEWPORT,
      },
    };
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
        control: "idle",
        secretTaint: false,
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
    expect(openResult.browser.profile).toEqual({
      kind: "named",
      name: "default",
    });
    expect(attachArgs.viewport.dpr).toBe(2);
    expect(ackArgs.seq).toBe(12);
    expect(navArgs.action.kind).toBe("reload");
    expect(inputArgs.event.kind).toBe("insertText");
    expect(controlArgs.action.kind).toBe("secretTaint");
  });

  it("enforces WorkspaceTarget binding and rejects client paths or dual owners at compile time", () => {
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

    expect(validByTask.taskId).toBe("t-1");
    expect(validByConv.conversationId).toBe("c-1");
    expect(bothOwners).toHaveProperty("conversationId");
    expect(badPath).toHaveProperty("cwd");
    expect(badProfile).toHaveProperty("profile");
  });

  it("covers browserHost Scenario B reverse registration, command events, and replies", () => {
    const registerCall: BrowserOperationCall<"browserHost"> = {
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
    };
    const registerResult: OperationResultOf<"browserHost", "register"> = {
      nodeId: "client-mac-1",
      commandTarget: browserHostCommandTarget("client-mac-1"),
      maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
      maxInFlight: BROWSER_MAX_IN_FLIGHT_FRAMES,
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
    const eventReply: OperationArgsOf<"browserHost", "reply"> = {
      kind: "event",
      nodeId: "client-mac-1",
      viewerId: "v-1",
      event: {
        kind: "closed",
        browserId: "br-mac-1",
        reason: "node_disconnected",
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
    expect(reverseCmd.command.kind).toBe("open");
    expect(resultReply.kind).toBe("result");
    expect(eventReply.kind).toBe("event");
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
        seq: 1,
        jpegBase64: "/9j/AA==",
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

  it("resolves default global named profile and explicit named/incognito profiles", () => {
    expect(BROWSER_DEFAULT_PROFILE).toBe("default");
    expect(resolveBrowserProfile(undefined)).toEqual({
      kind: "named",
      name: "default",
    });
    expect(resolveBrowserProfile({ kind: "named" })).toEqual({
      kind: "named",
      name: "default",
    });
    expect(resolveBrowserProfile({ kind: "named", name: "   " })).toEqual({
      kind: "named",
      name: "default",
    });
    expect(resolveBrowserProfile({ kind: "named", name: " work " })).toEqual({
      kind: "named",
      name: "work",
    });
    expect(resolveBrowserProfile({ kind: "incognito" })).toEqual({
      kind: "incognito",
    });
  });

  it("bounds screencast frames well below REMOTE_MAX_FRAME_BYTES and validates viewports/URLs", () => {
    expect(BROWSER_MAX_IN_FLIGHT_FRAMES).toBe(1);
    const envelopeAllowance = 64 * 1024;
    expect(
      base64EncodedLength(BROWSER_MAX_FRAME_BYTES) + envelopeAllowance,
    ).toBeLessThan(REMOTE_MAX_FRAME_BYTES / 8);

    // Valid JPEG frame fits; non-JPEG, empty, malformed, and oversized payloads are rejected.
    const validJpeg = Buffer.concat([
      Buffer.from([255, 216, 255]),
      Buffer.alloc(61, 65),
    ]).toString("base64");
    expect(fitsBrowserFrameData(validJpeg)).toBe(true);
    expect(fitsBrowserFrameData("")).toBe(false);
    expect(fitsBrowserFrameData("iVBORw0KGgo=")).toBe(false); // PNG magic, not JPEG
    expect(fitsBrowserFrameData("/9j/not-base64!")).toBe(false);
    const oversizedJpeg = Buffer.concat([
      Buffer.from([255, 216, 255]),
      Buffer.alloc(BROWSER_MAX_FRAME_BYTES - 2, 65),
    ]).toString("base64");
    expect(fitsBrowserFrameData(oversizedJpeg)).toBe(false);
    expect(fitsBrowserFrameData(validJpeg, 0)).toBe(false);

    // Viewport bounds.
    expect(fitsBrowserViewport({ width: 1280, height: 800, dpr: 2 })).toBe(
      true,
    );
    for (const bad of [
      { width: 63, height: 800, dpr: 1 },
      { width: 4097, height: 800, dpr: 1 },
      { width: 800, height: 63, dpr: 1 },
      { width: 800.5, height: 600, dpr: 1 },
      { width: 800, height: 600, dpr: 0 },
      { width: 800, height: 600, dpr: 5 },
      { width: 800, height: 600, dpr: Number.NaN },
    ]) {
      expect(fitsBrowserViewport(bad)).toBe(false);
    }

    // EMBRACE URL allowlist.
    for (const ok of [
      "http://127.0.0.1:3000/dashboard",
      "https://github.com/org/repo?tab=1",
      "about:blank",
    ]) {
      expect(isAllowedBrowserUrl(ok)).toBe(true);
    }
    for (const denied of [
      "",
      "file:///etc/passwd",
      "chrome://settings",
      "chrome-extension://abcdef/index.html",
      ["javascript", "alert(1)"].join(":"),
      "data:text/html,<script>alert(1)</script>",
      "about:srcdoc",
      "https://example.com/\nheader",
      "not a url",
    ]) {
      expect(isAllowedBrowserUrl(denied)).toBe(false);
    }
  });
});
