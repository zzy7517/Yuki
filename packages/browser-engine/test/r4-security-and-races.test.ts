import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BrowserEngine,
  CdpConnection,
  createBrowserNodeRunner,
  isBrowserEngineError,
  type CdpSocket,
  type EngineEvent,
} from "../src/index";
import { FakeCdpServer } from "./fake-cdp";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function createDownloadMockServer(): {
  readonly server: FakeCdpServer;
  readonly frameBySession: Map<string, string>;
  downloadPath: () => string | null;
} {
  const server = new FakeCdpServer();
  const frameBySession = new Map<string, string>();
  let targetSeq = 1;
  let sessionSeq = 1;
  let configuredDownloadPath: string | null = null;

  server.onCommand("Browser.setDownloadBehavior", (call) => {
    const path = call.params?.downloadPath;
    if (typeof path === "string") {
      configuredDownloadPath = path;
    }
    return {};
  });
  server.onCommand("Target.createTarget", () => ({
    targetId: `tgt_${String(targetSeq++)}`,
  }));
  server.onCommand("Target.attachToTarget", () => {
    const sessionId = `sess_${String(sessionSeq++)}`;
    frameBySession.set(sessionId, `frame_${sessionId}`);
    return { sessionId };
  });
  server.onCommand("Target.closeTarget", () => ({ success: true }));
  server.onCommand("Page.getFrameTree", (call) => {
    const frameId =
      (call.sessionId !== undefined
        ? frameBySession.get(call.sessionId)
        : undefined) ?? "frame_main";
    return {
      frameTree: {
        frame: { id: frameId, url: "about:blank" },
        childFrames: [],
      },
    };
  });
  server.onCommand("Page.getNavigationHistory", () => ({
    currentIndex: 0,
    entries: [{ id: 1, url: "about:blank", title: "" }],
  }));

  return {
    server,
    frameBySession,
    downloadPath: () => configuredDownloadPath,
  };
}

function createMockManagedLauncher(dataDir: string) {
  return async () => ({
    wsUrl: "ws://127.0.0.1:9222/devtools/browser/mock",
    pid: 12_345,
    executablePath: "/mock/chromium",
    userDataDir: join(dataDir, "profile"),
    onExit: () => () => {},
    close: async () => {},
  });
}

describe("R4 security, isolation, and protocol regressions", () => {
  it("enforces human actor on control/input and human-control/secretTaint on setViewport and downloads", async () => {
    const dataDir = await makeTempDir("yuki-r4-runner-");
    const { server, downloadPath } = createDownloadMockServer();

    const runner = createBrowserNodeRunner({
      dataDir,
      onFrame: () => {},
      onState: () => {},
      onClosed: () => {},
      createEngine: (engineOptions) =>
        new BrowserEngine({
          ...engineOptions,
          mode: "managed",
          managed: { dataDir },
          launchManaged: createMockManagedLauncher(dataDir),
          socketFactory: async () => server.createSocket(),
        }),
    });

    try {
      const opened = await runner.open({
        scope: "task-sec",
        mode: "managed",
      });

      // Stage a completed download owned by this tab.
      const dlDir = downloadPath();
      expect(dlDir).not.toBeNull();
      if (dlDir === null) {
        throw new Error("downloadPath was not configured");
      }
      await writeFile(join(dlDir, "dl-secret-1"), "top-secret-bytes");
      server.emitEvent("Browser.downloadWillBegin", {
        guid: "dl-secret-1",
        frameId: "frame_sess_1",
        suggestedFilename: "secret.txt",
        url: "https://example.test/secret.txt",
      });
      server.emitEvent("Browser.downloadProgress", {
        guid: "dl-secret-1",
        state: "completed",
        receivedBytes: 16,
        totalBytes: 16,
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });

      // Agent must NEVER invoke `control` or `input` directly.
      await expect(
        runner.command({
          browserId: opened.browserId,
          actor: "agent",
          command: { kind: "control", action: { kind: "release" } },
        }),
      ).rejects.toMatchObject({ code: "browser_policy_denied" });

      await expect(
        runner.command({
          browserId: opened.browserId,
          actor: "agent",
          command: {
            kind: "input",
            event: { kind: "insertText", text: "injected" },
          },
        }),
      ).rejects.toMatchObject({ code: "browser_policy_denied" });

      // Human takeover blocks agent `setViewport`, `readDownload`, and `discardDownload`.
      await runner.command({
        browserId: opened.browserId,
        actor: "human",
        command: { kind: "control", action: { kind: "takeover" } },
      });

      await expect(
        runner.command({
          browserId: opened.browserId,
          actor: "agent",
          command: {
            kind: "setViewport",
            viewport: { width: 800, height: 600, dpr: 1 },
          },
        }),
      ).rejects.toMatchObject({ code: "browser_control_conflict" });

      await expect(
        runner.command({
          browserId: opened.browserId,
          actor: "agent",
          command: {
            kind: "readDownload",
            downloadId: "dl-secret-1",
            offset: 0,
            maxBytes: 1024,
          },
        }),
      ).rejects.toMatchObject({ code: "browser_control_conflict" });

      await expect(
        runner.command({
          browserId: opened.browserId,
          actor: "agent",
          command: {
            kind: "discardDownload",
            downloadId: "dl-secret-1",
          },
        }),
      ).rejects.toMatchObject({ code: "browser_control_conflict" });

      // secretTaint blocks agent reads with `browser_policy_denied`, while human can still read.
      await runner.command({
        browserId: opened.browserId,
        actor: "human",
        command: {
          kind: "control",
          action: { kind: "secretTaint", enabled: true },
        },
      });

      await expect(
        runner.command({
          browserId: opened.browserId,
          actor: "agent",
          command: {
            kind: "readDownload",
            downloadId: "dl-secret-1",
            offset: 0,
            maxBytes: 1024,
          },
        }),
      ).rejects.toMatchObject({ code: "browser_policy_denied" });

      const humanChunk = await runner.command({
        browserId: opened.browserId,
        actor: "human",
        command: {
          kind: "readDownload",
          downloadId: "dl-secret-1",
          offset: 0,
          maxBytes: 1024,
        },
      });
      expect(humanChunk.kind).toBe("downloadChunk");
      if (humanChunk.kind === "downloadChunk") {
        expect(Buffer.from(humanChunk.dataBase64, "base64").toString()).toBe(
          "top-secret-bytes",
        );
      }
    } finally {
      await runner.dispose();
    }
  });

  it("isolates downloads per tab, fails closed on unattributable frames, and cleans up staged files on tab close", async () => {
    const dataDir = await makeTempDir("yuki-r4-downloads-");
    const events: EngineEvent[] = [];
    const { server, downloadPath } = createDownloadMockServer();
    const engine = new BrowserEngine({
      mode: "managed",
      managed: { dataDir },
      launchManaged: createMockManagedLauncher(dataDir),
      socketFactory: async () => server.createSocket(),
      onEvent: (event) => {
        events.push(event);
      },
    });

    try {
      const tabA = await engine.openTab({ scope: "ws-a" });
      const tabB = await engine.openTab({ scope: "ws-b" });

      const dlDir = downloadPath();
      expect(dlDir).not.toBeNull();
      if (dlDir === null) {
        throw new Error("downloadPath was not configured");
      }

      const fileA = join(dlDir, "dl-tab-a");
      await writeFile(fileA, "workspace-a-secret");
      server.emitEvent("Browser.downloadWillBegin", {
        guid: "dl-tab-a",
        frameId: "frame_sess_1",
        suggestedFilename: "a.bin",
        url: "https://a.test/a.bin",
      });
      server.emitEvent("Browser.downloadProgress", {
        guid: "dl-tab-a",
        state: "completed",
        receivedBytes: 18,
        totalBytes: 18,
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });

      // Tab B must NOT read or discard Tab A's download.
      await expect(
        engine.readDownloadChunk("dl-tab-a", 0, 1024, false, {
          expectedTabId: tabB.tabId,
        }),
      ).rejects.toSatisfy((error: unknown) =>
        isBrowserEngineError(error, "TAB_NOT_FOUND"),
      );
      await expect(
        engine.discardDownload("dl-tab-a", { expectedTabId: tabB.tabId }),
      ).rejects.toSatisfy((error: unknown) =>
        isBrowserEngineError(error, "TAB_NOT_FOUND"),
      );

      // Unattributable frame with 2 live tabs fails closed instead of leaking to another tab.
      const orphanFile = join(dlDir, "dl-orphan");
      await writeFile(orphanFile, "orphan-bytes");
      server.emitEvent("Browser.downloadWillBegin", {
        guid: "dl-orphan",
        frameId: "frame_unknown_999",
        suggestedFilename: "orphan.bin",
        url: "https://unknown.test/orphan.bin",
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(
        events.some(
          (e) => e.type === "download" && e.download.downloadId === "dl-orphan",
        ),
      ).toBe(false);
      expect(existsSync(orphanFile)).toBe(false);

      // Closing Tab A cleans up Tab A's staged download file from disk.
      expect(existsSync(fileA)).toBe(true);
      await engine.closeTab(tabA.tabId);
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(existsSync(fileA)).toBe(false);
    } finally {
      await engine.close();
    }
  });

  it("validates readDownloadChunk maxBytes, latches mid-download taint, and cleans deferred unattributed files", async () => {
    const dataDir = await makeTempDir("yuki-r4-dl-race-");
    const { server, downloadPath } = createDownloadMockServer();
    const engine = new BrowserEngine({
      mode: "managed",
      managed: { dataDir },
      launchManaged: createMockManagedLauncher(dataDir),
      socketFactory: async () => server.createSocket(),
    });

    try {
      const tabA = await engine.openTab({ scope: "ws-a" });
      await engine.openTab({ scope: "ws-b" });
      const liveTabA = engine.getTab(tabA.tabId);

      const dlDir = downloadPath();
      expect(dlDir).not.toBeNull();
      if (dlDir === null) {
        throw new Error("downloadPath was not configured");
      }

      // 1. Download starts while untainted, then secretTaint flickers ON during progress and OFF before read.
      const fileTainted = join(dlDir, "dl-mid-taint");
      await writeFile(fileTainted, "secret-token-payload");
      server.emitEvent("Browser.downloadWillBegin", {
        guid: "dl-mid-taint",
        frameId: "frame_sess_1",
        suggestedFilename: "secret.txt",
        url: "https://a.test/secret.txt",
      });
      liveTabA.setSecretTaint(true);
      server.emitEvent("Browser.downloadProgress", {
        guid: "dl-mid-taint",
        state: "inProgress",
        receivedBytes: 10,
        totalBytes: 20,
      });
      liveTabA.setSecretTaint(false);
      server.emitEvent("Browser.downloadProgress", {
        guid: "dl-mid-taint",
        state: "completed",
        receivedBytes: 20,
        totalBytes: 20,
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });

      // Agent must be blocked because the download crossed a secretTaint window.
      await expect(
        engine.readDownloadChunk("dl-mid-taint", 0, 64, false, {
          expectedTabId: tabA.tabId,
          actor: "agent",
        }),
      ).rejects.toSatisfy((error: unknown) =>
        isBrowserEngineError(error, "SECRET_TAINT_BLOCKED"),
      );

      // Human actor can read, but invalid maxBytes (NaN, 0, -5, Infinity) must fail closed.
      for (const badMax of [Number.NaN, 0, -5, Number.POSITIVE_INFINITY]) {
        await expect(
          engine.readDownloadChunk("dl-mid-taint", 0, badMax, false, {
            expectedTabId: tabA.tabId,
            actor: "human",
          }),
        ).rejects.toSatisfy((error: unknown) =>
          isBrowserEngineError(error, "ACTION_FAILED"),
        );
      }

      // 2. Unattributed download whose file is created by Chromium AFTER downloadWillBegin.
      const deferredOrphan = join(dlDir, "dl-deferred-orphan");
      server.emitEvent("Browser.downloadWillBegin", {
        guid: "dl-deferred-orphan",
        frameId: "frame_unknown_888",
        suggestedFilename: "late.bin",
        url: "https://unknown.test/late.bin",
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      await writeFile(deferredOrphan, "created-after-begin");
      server.emitEvent("Browser.downloadProgress", {
        guid: "dl-deferred-orphan",
        state: "completed",
        receivedBytes: 19,
        totalBytes: 19,
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(existsSync(deferredOrphan)).toBe(false);
    } finally {
      await engine.close();
    }
  });

  it("returns defaultMode inside supportedModes when Chromium is missing and no attachPort is set", async () => {
    const dataDir = await makeTempDir("yuki-r4-probe-");
    const runner = createBrowserNodeRunner({
      dataDir,
      onFrame: () => {},
      onState: () => {},
      onClosed: () => {},
      probeEnvironment: async () => ({
        ok: false,
        platform: "linux",
        executablePath: null,
        source: "none",
        version: null,
        hasCjkFonts: true,
        sandboxHint: null,
        issues: [
          {
            code: "BROWSER_MISSING",
            severity: "error",
            message: "No Chromium binary found",
          },
        ],
      }),
    });

    try {
      const reply = await runner.probe();
      expect(reply.available).toBe(false);
      expect(reply.supportedModes).toEqual(["attach"]);
      expect(reply.defaultMode).toBe("attach");
      expect(reply.supportedModes).toContain(reply.defaultMode);
    } finally {
      await runner.dispose();
    }
  });

  it("closes CDP socket without forbidden 1006 close code on socket error", () => {
    const closeCalls: { readonly code?: number; readonly reason?: string }[] =
      [];
    const errorListeners = new Set<(error: Error) => void>();

    const socket: CdpSocket = {
      send: () => {},
      close: (code?: number, reason?: string) => {
        if (code === 1006) {
          throw new Error("InvalidAccessError: close code 1006 is forbidden");
        }
        closeCalls.push({
          ...(code !== undefined ? { code } : {}),
          ...(reason !== undefined ? { reason } : {}),
        });
      },
      onMessage: () => () => {},
      onClose: () => () => {},
      onError: (listener) => {
        errorListeners.add(listener);
        return () => {
          errorListeners.delete(listener);
        };
      },
    };

    const conn = new CdpConnection(socket);
    for (const listener of errorListeners) {
      listener(new Error("boom"));
    }

    expect(conn.isClosed()).toBe(true);
    expect(closeCalls).toEqual([{}]);
  });
});
