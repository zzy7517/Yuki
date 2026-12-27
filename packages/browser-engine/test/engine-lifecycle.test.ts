import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve as resolvePath } from "node:path";
import process from "node:process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BrowserEngine,
  createBrowserNodeRunner,
  isBrowserEngineError,
  type EngineEvent,
} from "../src/index";
import { FakeCdpServer } from "./fake-cdp";

afterEach(() => {
  vi.useRealTimers();
});

function createMockCdpServer(): FakeCdpServer {
  const server = new FakeCdpServer();
  let targetSeq = 1;
  let sessionSeq = 1;
  let contextSeq = 1;

  server.onCommand("Target.createBrowserContext", () => ({
    browserContextId: `ctx_${String(contextSeq++)}`,
  }));
  server.onCommand("Target.disposeBrowserContext", () => ({}));
  server.onCommand("Target.createTarget", () => ({
    targetId: `tgt_${String(targetSeq++)}`,
  }));
  server.onCommand("Target.attachToTarget", () => ({
    sessionId: `sess_${String(sessionSeq++)}`,
  }));
  server.onCommand("Target.closeTarget", () => ({ success: true }));
  server.onCommand("Page.getNavigationHistory", () => ({
    currentIndex: 0,
    entries: [{ id: 1, url: "about:blank", title: "" }],
  }));
  return server;
}

describe("BrowserEngine lifecycle, contexts, limits, and idle reaping", () => {
  function fixture() {
    const server = createMockCdpServer();
    const events: EngineEvent[] = [];
    let now = 100;
    const engine = new BrowserEngine({
      mode: "attach",
      attach: { target: "ws://127.0.0.1:9222/devtools/browser/mock" },
      socketFactory: async () => {
        await Promise.resolve();
        return server.createSocket();
      },
      now: () => now,
      idle: { tabIdleTimeoutMs: 5000, tabSweepIntervalMs: 0 },
      onEvent(event) {
        events.push(event);
      },
    });
    return {
      server,
      engine,
      events,
      expire: () => {
        now += 6000;
      },
    };
  }

  it("releases a shared context once when the target dies during initialization", async () => {
    const { server, engine } = fixture();
    const context = { isolated: "shared" };
    const first = await engine.openTab({ context });
    server.onCommand("Log.enable", () => {
      server.emitEvent("Target.targetDestroyed", { targetId: "tgt_2" });
      return {};
    });
    await expect(engine.openTab({ context })).rejects.toThrow();
    const releases = () =>
      server.calls.filter(
        (call) => call.method === "Target.disposeBrowserContext",
      );
    expect(releases()).toHaveLength(0);
    await engine.closeTab(first.tabId);
    expect(releases()).toHaveLength(1);
    await engine.close();
  });

  it("rechecks human control acquired while the preceding idle target closes", async () => {
    const { engine, expire } = fixture();
    const a = await engine.openTab();
    const b = await engine.openTab();
    expire();
    const sweep = engine.sweepIdleTabs();
    engine.getTab(b.tabId).setController("human");
    expect(await sweep).toEqual([a.tabId]);
    expect(engine.getTab(b.tabId).controller()).toBe("human");
    await engine.close();
  });

  it("adopts nested popups even when their opener is still being attached", async () => {
    const { server, engine } = fixture();
    const tab = await engine.openTab({ scope: "project" });
    for (const [openerId, targetId] of [
      [tab.targetId, "child"],
      ["child", "grandchild"],
    ]) {
      server.emitEvent("Target.targetCreated", {
        targetInfo: { type: "page", openerId, targetId },
      });
    }
    await vi.waitFor(
      () => {
        expect(
          engine.listTabs("project").map((item) => item.targetId),
        ).toContain("grandchild");
      },
      { timeout: 500 },
    );
    await engine.close();
  });

  it.each(["before", "after"])(
    "waits for its loader even if load fires %s the navigate reply",
    async (order) => {
      const { engine, server } = fixture();
      const info = await engine.openTab();
      const tab = engine.getTab(info.tabId);
      const started = Promise.withResolvers<void>();
      const load = (loaderId: string): void => {
        server.emitEvent(
          "Page.lifecycleEvent",
          { name: "load", loaderId, frameId: "main" },
          "sess_1",
        );
      };
      server.onCommand("Page.navigate", () => {
        started.resolve();
        server.emitEvent("Page.loadEventFired", {}, "sess_1");
        server.emitEvent(
          "Page.frameStoppedLoading",
          { frameId: "main" },
          "sess_1",
        );
        load("old");
        if (order === "before") {
          load("new");
        }
        return { frameId: "main", loaderId: "new" };
      });
      const navigation = tab.navigate("https://example.test/", {
        timeoutMs: 500,
      });
      await started.promise;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      if (order === "after") {
        expect(tab.info().loading).toBe(true);
        load("new");
      }
      const result = await navigation;
      expect(result.effects.loadError).toBeNull();
      await engine.close();
    },
  );

  it("rejects navigation if the tab closes before the document loads", async () => {
    const { engine, server } = fixture();
    const info = await engine.openTab();
    const started = Promise.withResolvers<void>();
    server.onCommand("Page.navigate", () => {
      started.resolve();
      return { frameId: "main", loaderId: "waiting" };
    });
    const navigation = engine
      .getTab(info.tabId)
      .navigate("https://example.test/");
    await started.promise;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    const result = expect(navigation).rejects.toMatchObject({
      code: "TAB_NOT_FOUND",
    });
    await engine.closeTab(info.tabId);
    await result;
    await engine.close();
  });

  it("releases a select probe completed after the document changed", async () => {
    const { engine, server, events } = fixture();
    const info = await engine.openTab();
    server.onCommand("Runtime.evaluate", () => ({
      result: { objectId: "select" },
    }));
    server.onCommand("Runtime.callFunctionOn", () => {
      server.emitEvent(
        "Page.frameNavigated",
        { frame: { id: "main", url: "https://next.test/" } },
        "sess_1",
      );
      return {
        result: {
          value: {
            bounds: { x: 0, y: 0, width: 120, height: 30 },
            multiple: false,
            options: [{ index: 0, label: "A" }],
          },
        },
      };
    });
    await engine
      .getTab(info.tabId)
      .dispatchHumanInput({ kind: "mouse", action: "down", x: 1, y: 1 });
    expect(events.filter((e) => e.type === "selectPopup")).toHaveLength(0);
    expect(
      server.calls.some(
        (c) =>
          c.method === "Runtime.releaseObject" &&
          c.params?.objectId === "select",
      ),
    ).toBe(true);
    await engine.close();
  });

  it("tracks tabs opened while the previous runner engines shut down", async () => {
    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const runner = createBrowserNodeRunner({
      dataDir: tmpdir(),
      onFrame() {},
      onState() {},
      onClosed() {},
      createEngine(options) {
        const server = createMockCdpServer();
        server.onCommand("Target.closeTarget", async () => {
          closing.resolve();
          await release.promise;
          return { success: true };
        });
        return new BrowserEngine({
          ...options,
          attach: { target: "ws://127.0.0.1:9222/devtools/browser/mock" },
          socketFactory: async () => {
            await Promise.resolve();
            return server.createSocket();
          },
        });
      },
    });
    await runner.open({ scope: "ws", mode: "attach", attachPort: 9222 });
    const stopped = runner.closeAll("idle_timeout");
    await closing.promise;
    const fresh = await runner.open({
      scope: "ws",
      mode: "attach",
      attachPort: 9222,
    });
    release.resolve();
    await stopped;
    expect(runner.hasTab(fresh.browserId)).toBe(true);
    expect(runner.hasLiveTabs()).toBe(true);
    await runner.dispose();
  });

  it("supports persistent default context alongside incognito and named isolated CDP contexts", async () => {
    const server = createMockCdpServer();
    const engine = new BrowserEngine({
      mode: "attach",
      attach: { target: "ws://127.0.0.1:9222/devtools/browser/mock" },
      socketFactory: async () => server.createSocket(),
    });

    const defaultTab = await engine.openTab({ context: "default" });
    const incognitoTab = await engine.openTab({ context: "incognito" });
    const isoA1 = await engine.openTab({ context: { isolated: "ws-a" } });
    const isoA2 = await engine.openTab({ context: { isolated: "ws-a" } });

    expect(defaultTab.contextKey).toBe("default");
    expect(incognitoTab.contextKey).toBe("incognito:ctx_1");
    expect(isoA1.contextKey).toBe("isolated:ws-a");
    expect(isoA2.contextKey).toBe("isolated:ws-a");

    const createCtxCalls = server.calls.filter(
      (c) => c.method === "Target.createBrowserContext",
    );
    // Only 2 browser contexts created: one for incognito, one shared for ws-a
    expect(createCtxCalls).toHaveLength(2);

    // Closing incognito disposes ctx_1 immediately
    await engine.closeTab(incognitoTab.tabId);
    expect(
      server.calls.some(
        (c) =>
          c.method === "Target.disposeBrowserContext" &&
          c.params?.browserContextId === "ctx_1",
      ),
    ).toBe(true);

    // Closing first ws-a tab does NOT dispose ctx_2 yet; closing second DOES
    await engine.closeTab(isoA1.tabId);
    expect(
      server.calls.some(
        (c) =>
          c.method === "Target.disposeBrowserContext" &&
          c.params?.browserContextId === "ctx_2",
      ),
    ).toBe(false);

    await engine.closeTab(isoA2.tabId);
    expect(
      server.calls.some(
        (c) =>
          c.method === "Target.disposeBrowserContext" &&
          c.params?.browserContextId === "ctx_2",
      ),
    ).toBe(true);

    await engine.close();
  });

  it("evicts oldest idle unviewed tab under limits and rejects when all tabs are viewed", async () => {
    let fakeNow = 1000;
    const events: EngineEvent[] = [];
    const server = createMockCdpServer();
    const engine = new BrowserEngine({
      mode: "attach",
      attach: { target: "ws://127.0.0.1:9222/devtools/browser/mock" },
      socketFactory: async () => server.createSocket(),
      limits: { maxPerScope: 2, maxTotal: 4 },
      now: () => fakeNow,
      onEvent: (event) => {
        events.push(event);
      },
    });

    const t1 = await engine.openTab({ scope: "proj-1" });
    fakeNow += 500;
    const t2 = await engine.openTab({ scope: "proj-1" });
    fakeNow += 500;
    // Opening t3 evicts oldest idle tab t1
    const t3 = await engine.openTab({ scope: "proj-1" });

    expect(engine.listTabs("proj-1").map((t) => t.tabId)).toEqual([
      t2.tabId,
      t3.tabId,
    ]);
    expect(
      events.some(
        (e) =>
          e.type === "tabClosed" &&
          e.tabId === t1.tabId &&
          e.reason === "lru_evicted",
      ),
    ).toBe(true);

    // Attach viewers to both remaining tabs: next openTab must fail with TAB_LIMIT_EXCEEDED
    await engine.getTab(t2.tabId).attachScreencast("v1", { onFrame: () => {} });
    await engine.getTab(t3.tabId).attachScreencast("v2", { onFrame: () => {} });
    await expect(engine.openTab({ scope: "proj-1" })).rejects.toSatisfy(
      (error: unknown) => isBrowserEngineError(error, "TAB_LIMIT_EXCEEDED"),
    );

    await engine.close();
  });

  it("reaps idle unviewed tabs after tabIdleTimeoutMs while keeping viewed tabs alive", async () => {
    vi.useFakeTimers();
    let fakeNow = 10_000;
    const events: EngineEvent[] = [];
    const server = createMockCdpServer();

    const engine = new BrowserEngine({
      mode: "attach",
      attach: { target: "ws://127.0.0.1:9222/devtools/browser/mock" },
      socketFactory: async () => server.createSocket(),
      idle: {
        tabIdleTimeoutMs: 5000,
        tabSweepIntervalMs: 1000,
        browserIdleTimeoutMs: 0,
      },
      now: () => fakeNow,
      onEvent: (event) => {
        events.push(event);
      },
    });

    const idleTab = await engine.openTab();
    const viewedTab = await engine.openTab();
    await engine.getTab(viewedTab.tabId).attachScreencast("viewer-1", {
      onFrame: () => {},
    });

    fakeNow += 6000;
    await vi.advanceTimersByTimeAsync(1100);

    expect(engine.listTabs().map((t) => t.tabId)).toEqual([viewedTab.tabId]);
    expect(
      events.some(
        (e) =>
          e.type === "tabClosed" &&
          e.tabId === idleTab.tabId &&
          e.reason === "idle_reaped",
      ),
    ).toBe(true);

    await engine.close();
  });

  it("auto-exits managed Chromium after browserIdleTimeoutMs with 0 live tabs and relaunches on next openTab", async () => {
    vi.useFakeTimers();
    const events: EngineEvent[] = [];
    let launchCount = 0;
    let processClosedCount = 0;

    const engine = new BrowserEngine({
      mode: "managed",
      idle: {
        browserIdleTimeoutMs: 5000,
        tabIdleTimeoutMs: 0,
      },
      launchManaged: async () => {
        launchCount += 1;
        return {
          wsUrl: `ws://127.0.0.1:9222/devtools/browser/run_${String(launchCount)}`,
          pid: 10_000 + launchCount,
          executablePath: "/mock/chromium",
          userDataDir: "/tmp/mock-profile",
          onExit: () => () => {},
          close: async () => {
            processClosedCount += 1;
          },
        };
      },
      socketFactory: async () => createMockCdpServer().createSocket(),
      onEvent: (event) => {
        events.push(event);
      },
    });

    const tab1 = await engine.openTab();
    expect(launchCount).toBe(1);
    expect(engine.isRunning()).toBe(true);

    await engine.closeTab(tab1.tabId);
    expect(engine.isRunning()).toBe(true);
    expect(processClosedCount).toBe(0);

    await vi.advanceTimersByTimeAsync(5000);
    expect(engine.isRunning()).toBe(false);
    expect(processClosedCount).toBe(1);
    expect(
      events.some(
        (e) => e.type === "browserStopped" && e.reason === "idle_timeout",
      ),
    ).toBe(true);

    // Opening a new tab transparently relaunches a single managed process
    const tab2 = await engine.openTab();
    expect(launchCount).toBe(2);
    expect(engine.isRunning()).toBe(true);
    expect(engine.listTabs().map((t) => t.tabId)).toEqual([tab2.tabId]);

    await engine.close();
    expect(processClosedCount).toBe(2);
  });

  it("serializes concurrent openTab() calls so isolated contexts are shared and tab limits are never exceeded", async () => {
    const server = createMockCdpServer();
    const engine = new BrowserEngine({
      mode: "attach",
      attach: { target: "ws://127.0.0.1:9222/devtools/browser/mock" },
      socketFactory: async () => server.createSocket(),
      limits: { maxPerScope: 2, maxTotal: 2 },
    });

    const [t1, t2] = await Promise.all([
      engine.openTab({ scope: "s1", context: { isolated: "shared-ws" } }),
      engine.openTab({ scope: "s1", context: { isolated: "shared-ws" } }),
    ]);

    expect(t1.contextKey).toBe("isolated:shared-ws");
    expect(t2.contextKey).toBe("isolated:shared-ws");
    // Only ONE browserContext created for the concurrent isolated openTab calls!
    expect(
      server.calls.filter((c) => c.method === "Target.createBrowserContext"),
    ).toHaveLength(1);

    // Closing t1 must NOT dispose the shared context while t2 is still alive
    await engine.closeTab(t1.tabId);
    expect(
      server.calls.filter((c) => c.method === "Target.disposeBrowserContext"),
    ).toHaveLength(0);

    // Concurrent openTab beyond maxPerScope=2 enforces limit strictly
    await Promise.all([
      engine.openTab({ scope: "s1" }),
      engine.openTab({ scope: "s1" }),
      engine.openTab({ scope: "s1" }),
    ]);
    expect(engine.listTabs("s1")).toHaveLength(2);

    await engine.close();
  });

  it("cleans up launched Chromium process cleanly when close() races with launchManaged()", async () => {
    const launchStarted = Promise.withResolvers<void>();
    const launchGate = Promise.withResolvers<void>();
    let closedProcess = false;
    const engine = new BrowserEngine({
      mode: "managed",
      launchManaged: async () => {
        launchStarted.resolve();
        await launchGate.promise;
        return {
          wsUrl: "ws://127.0.0.1:9222/devtools/browser/race",
          pid: 12_345,
          executablePath: "/mock/chromium",
          userDataDir: "/tmp/mock-race",
          onExit: () => () => {},
          close: async () => {
            closedProcess = true;
          },
        };
      },
      socketFactory: async () => createMockCdpServer().createSocket(),
    });

    const openTask = engine.openTab();
    await launchStarted.promise;
    const closeTask = engine.close();
    launchGate.resolve();

    await expect(openTask).rejects.toSatisfy((error: unknown) =>
      isBrowserEngineError(error, "ENGINE_CLOSED"),
    );
    await closeTask;
    expect(closedProcess).toBe(true);
    expect(engine.isRunning()).toBe(false);
  });

  it("bundles cleanly into a single CommonJS file with esbuild and zero Electron references", async () => {
    const repoRoot = resolvePath(import.meta.dirname, "..", "..", "..");
    const esbuildBin = resolvePath(
      repoRoot,
      "apps",
      "remote",
      "node_modules",
      ".bin",
      process.platform === "win32" ? "esbuild.cmd" : "esbuild",
    );
    const entry = resolvePath(import.meta.dirname, "..", "src", "index.ts");
    const bundled = await new Promise<string>((resolve, reject) => {
      execFile(
        esbuildBin,
        [
          entry,
          "--bundle",
          "--platform=node",
          "--target=node24",
          "--format=cjs",
        ],
        { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error !== null) {
            reject(new Error(`esbuild failed: ${stderr || error.message}`));
            return;
          }
          resolve(stdout);
        },
      );
    });
    expect(bundled.length).toBeGreaterThan(1000);
    expect(bundled.toLowerCase()).not.toContain('require("electron")');
    expect(bundled.toLowerCase()).not.toContain("require('electron')");
  });
});
