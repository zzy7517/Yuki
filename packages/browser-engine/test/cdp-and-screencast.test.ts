import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BrowserTab,
  CdpConnection,
  CdpSession,
  isBrowserEngineError,
  ScreencastController,
  type ScreencastFrame,
} from "../src/index";
import { FakeCdpServer } from "./fake-cdp";

afterEach(() => {
  vi.useRealTimers();
});

describe("CdpConnection and Single-Owner CdpSession queue", () => {
  it("serializes normal commands FIFO while allowing out-of-band bypass commands", async () => {
    const server = new FakeCdpServer();
    const order: string[] = [];
    const firstGate = Promise.withResolvers<void>();

    server.onCommand("Step.one", async () => {
      order.push("start:one");
      await firstGate.promise;
      order.push("end:one");
      return { step: 1 };
    });
    server.onCommand("Step.two", () => {
      order.push("run:two");
      return { step: 2 };
    });
    server.onCommand("Page.handleJavaScriptDialog", () => {
      order.push("bypass:dialog");
      return {};
    });

    const conn = new CdpConnection(server.createSocket());
    const session = new CdpSession(conn, "sess-1");

    const p1 = session.send("Step.one");
    const p2 = session.send("Step.two");

    // Yield microtasks so Step.one is in flight and Step.two is queued behind it.
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["start:one"]);

    // Bypass command executes immediately without waiting for Step.one!
    await session.sendBypass("Page.handleJavaScriptDialog", { accept: true });
    expect(order).toEqual(["start:one", "bypass:dialog"]);

    firstGate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ step: 1 });
    expect(r2).toEqual({ step: 2 });
    expect(order).toEqual(["start:one", "bypass:dialog", "end:one", "run:two"]);

    session.dispose();
    conn.close();
  });

  it("rejects in-flight commands cleanly on disconnect and wraps protocol errors", async () => {
    const server = new FakeCdpServer();
    server.onCommand("Fail.me", () => {
      throw new Error("boom");
    });
    server.onCommand("Hang.me", async () => {
      await new Promise<void>(() => {
        // Never resolves
      });
      return {};
    });

    const conn = new CdpConnection(server.createSocket());
    await expect(conn.send("Fail.me")).rejects.toSatisfy((error: unknown) =>
      isBrowserEngineError(error, "CDP_PROTOCOL_ERROR"),
    );

    const hanging = conn.send("Hang.me");
    server.disconnect();
    await expect(hanging).rejects.toSatisfy((error: unknown) =>
      isBrowserEngineError(error, "CDP_DISCONNECTED"),
    );
  });

  it("immediately rejects in-flight session commands on CdpSession.dispose() without hanging", async () => {
    const server = new FakeCdpServer();
    server.onCommand("Slow.cmd", async () => {
      await new Promise<void>(() => {
        // Never resolves
      });
      return {};
    });

    const conn = new CdpConnection(server.createSocket());
    const session = new CdpSession(conn, "sess-abort");
    const pending = session.send("Slow.cmd");
    await Promise.resolve();

    session.dispose();
    await expect(pending).rejects.toSatisfy((error: unknown) =>
      isBrowserEngineError(error, "CDP_DISCONNECTED"),
    );
    conn.close();
  });

  it("fails safe (dismisses dialog) when dialogPolicy.onDialog throws instead of deadlocking", async () => {
    const server = new FakeCdpServer();
    const handled: Record<string, unknown>[] = [];
    server.onCommand("Page.getNavigationHistory", () => ({
      currentIndex: 0,
      entries: [{ id: 1, url: "https://app.test/", title: "App" }],
    }));
    server.onCommand("Page.handleJavaScriptDialog", (call) => {
      handled.push(call.params ?? {});
      return {};
    });

    const conn = new CdpConnection(server.createSocket());
    const session = new CdpSession(conn, "sess-throw");
    const tab = new BrowserTab({
      tabId: "tab_throw",
      targetId: "tgt_throw",
      scope: "default",
      contextKey: "default",
      session,
      defaultViewport: { width: 1280, height: 800, dpr: 1 },
      allowedUploadRoots: [],
      dialogPolicy: {
        onDialog: () => {
          throw new Error("callback bug");
        },
      },
    });
    await tab.initialize();

    server.emitEvent(
      "Page.javascriptDialogOpening",
      { type: "alert", message: "boom", url: "https://app.test/" },
      "sess-throw",
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(handled).toEqual([{ accept: false }]);

    tab.dispose();
    conn.close();
  });

  it("handles Page.javascriptDialogOpening out-of-band without deadlocking evaluate()", async () => {
    const server = new FakeCdpServer();
    const evalGate = Promise.withResolvers<void>();
    const dialogCommands: Record<string, unknown>[] = [];

    server.onCommand("Page.getNavigationHistory", () => ({
      currentIndex: 0,
      entries: [{ id: 1, url: "https://app.test/", title: "App" }],
    }));
    server.onCommand("Runtime.evaluate", async () => {
      // Simulate Chromium emitting javascriptDialogOpening while Runtime.evaluate is blocked
      server.emitEvent(
        "Page.javascriptDialogOpening",
        { type: "alert", message: "Hello alert!", url: "https://app.test/" },
        "sess-dlg",
      );
      await evalGate.promise;
      return { result: { type: "string", value: "after-alert" } };
    });
    server.onCommand("Page.handleJavaScriptDialog", (call) => {
      dialogCommands.push(call.params ?? {});
      evalGate.resolve();
      return {};
    });

    const conn = new CdpConnection(server.createSocket());
    const session = new CdpSession(conn, "sess-dlg");
    const tab = new BrowserTab({
      tabId: "tab_dlg",
      targetId: "tgt_dlg",
      scope: "default",
      contextKey: "default",
      session,
      defaultViewport: { width: 1280, height: 800, dpr: 1 },
      allowedUploadRoots: [],
    });
    await tab.initialize();

    const evalRes = await tab.evaluate("alert('Hello alert!'); 'after-alert'");
    expect(evalRes.value).toBe("after-alert");
    expect(dialogCommands).toEqual([{ accept: true }]);
    expect(evalRes.effects.dialogsHandled).toEqual([
      { type: "alert", message: "Hello alert!", accepted: true },
    ]);

    // Confirm dialogs are dismissed by default to prevent destructive actions
    server.emitEvent(
      "Page.javascriptDialogOpening",
      {
        type: "confirm",
        message: "Delete everything?",
        url: "https://app.test/",
      },
      "sess-dlg",
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(dialogCommands[1]).toEqual({ accept: false });

    tab.dispose();
    conn.close();
  });
});

describe("Ack-gated ScreencastController", () => {
  it("emits 0 frames when unattached, enforces per-viewer inFlight ack gate, drops stale frames, and settles quality", async () => {
    vi.useFakeTimers();
    let fakeNow = 10_000;

    const server = new FakeCdpServer();
    server.onCommand("Page.captureScreenshot", () => ({
      data: "CRISP_SETTLE_FRAME",
    }));

    const conn = new CdpConnection(server.createSocket());
    const session = new CdpSession(conn, "sess-sc");
    const sc = new ScreencastController(session, {
      highQuality: 85,
      lowQuality: 55,
      settleMs: 300,
      burstWindowMs: 200,
      burstFrameThreshold: 3,
      now: () => fakeNow,
    });

    // Zero viewers: no Page.startScreencast call!
    expect(
      server.calls.filter((c) => c.method === "Page.startScreencast"),
    ).toHaveLength(0);

    const viewerAFrames: ScreencastFrame[] = [];
    const viewerBFrames: ScreencastFrame[] = [];

    await sc.attachViewer("viewer-a", {
      viewport: { width: 1024, height: 768, dpr: 2 },
      onFrame: (frame) => {
        viewerAFrames.push(frame);
      },
    });
    await sc.attachViewer("viewer-b", {
      onFrame: (frame) => {
        viewerBFrames.push(frame);
        // Fast viewer B acks immediately
        sc.ackFrame("viewer-b", frame.seq);
      },
    });

    expect(
      server.calls.some(
        (c) =>
          c.method === "Emulation.setDeviceMetricsOverride" &&
          c.params?.width === 1024 &&
          c.params.deviceScaleFactor === 2,
      ),
    ).toBe(true);
    expect(
      server.calls.filter((c) => c.method === "Page.startScreencast"),
    ).toHaveLength(1);

    // Emit 3 rapid frames while slow viewer-a has NOT acked frame 1
    fakeNow += 20;
    server.emitEvent(
      "Page.screencastFrame",
      {
        data: "FRAME_1",
        sessionId: 1,
        metadata: { deviceWidth: 1024, deviceHeight: 768 },
      },
      "sess-sc",
    );
    fakeNow += 20;
    server.emitEvent(
      "Page.screencastFrame",
      {
        data: "FRAME_2",
        sessionId: 2,
        metadata: { deviceWidth: 1024, deviceHeight: 768 },
      },
      "sess-sc",
    );
    fakeNow += 20;
    server.emitEvent(
      "Page.screencastFrame",
      {
        data: "FRAME_3",
        sessionId: 3,
        metadata: { deviceWidth: 1024, deviceHeight: 768 },
      },
      "sess-sc",
    );

    // Viewer A only received FRAME_1 (strict inFlight = 1 gate), Viewer B got all 3!
    expect(viewerAFrames.map((f) => f.dataBase64)).toEqual(["FRAME_1"]);
    expect(viewerBFrames.map((f) => f.dataBase64)).toEqual([
      "FRAME_1",
      "FRAME_2",
      "FRAME_3",
    ]);
    // Only FRAME_2 was overwritten/dropped (FRAME_3 is queued and delivered on ack)
    expect(sc.stats().droppedFrames).toBe(1);
    // Burst dropped quality to 55
    expect(sc.stats().currentQuality).toBe(55);

    // Physical pixel dimensions (width * dpr) passed to Page.startScreencast
    const firstStart = server.calls.find(
      (c) => c.method === "Page.startScreencast",
    );
    expect(firstStart?.params?.maxWidth).toBe(2048);
    expect(firstStart?.params?.maxHeight).toBe(1536);

    // Once Viewer A acks FRAME_1, it skips stale FRAME_2 and gets latest FRAME_3!
    const firstSeq = viewerAFrames[0]?.seq ?? 0;
    sc.ackFrame("viewer-a", firstSeq);
    expect(viewerAFrames.map((f) => f.dataBase64)).toEqual([
      "FRAME_1",
      "FRAME_3",
    ]);
    const secondSeq = viewerAFrames[1]?.seq ?? 0;
    sc.ackFrame("viewer-a", secondSeq);

    // After settleMs (300ms) of calm, quality returns to 85 and a crisp frame is pushed!
    fakeNow += 300;
    await vi.advanceTimersByTimeAsync(300);
    expect(sc.stats().currentQuality).toBe(85);
    expect(viewerAFrames.at(-1)?.dataBase64).toBe("CRISP_SETTLE_FRAME");
    expect(viewerAFrames.at(-1)?.quality).toBe(85);

    // Chrome rejects a second start on an active screencast.
    expect(
      server.calls
        .filter(
          (c) =>
            c.method === "Page.startScreencast" ||
            c.method === "Page.stopScreencast",
        )
        .map((c) => c.params?.quality ?? "stop"),
    ).toEqual([85, "stop", 55, "stop", 85]);

    // Detaching all viewers stops screencast
    await sc.detachViewer("viewer-a");
    expect(sc.stats().running).toBe(true);
    await sc.detachViewer("viewer-b");
    expect(sc.stats().running).toBe(false);
    expect(server.calls.some((c) => c.method === "Page.stopScreencast")).toBe(
      true,
    );

    sc.dispose();
    session.dispose();
    conn.close();
  });

  it("rolls back a rejected first attach and stops an in-flight start on disposal", async () => {
    const server = new FakeCdpServer();
    const conn = new CdpConnection(server.createSocket());
    const session = new CdpSession(conn, "startup");
    const sc = new ScreencastController(session);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    server.onCommand("Page.startScreencast", () => {
      throw new Error("start failed");
    });
    await expect(
      sc.attachViewer("failed", { onFrame: () => {} }),
    ).rejects.toThrow("start failed");
    expect(sc.viewerCount()).toBe(0);
    server.onCommand("Page.startScreencast", async () => {
      started.resolve();
      await gate.promise;
      return {};
    });
    const attach = sc.attachViewer("retry", { onFrame: () => {} });
    await started.promise;
    sc.dispose();
    gate.resolve();
    await attach;
    session.dispose();
    conn.close();
    expect(server.calls.at(-1)?.method).toBe("Page.stopScreencast");
    expect(sc.stats().running).toBe(false);
  });

  it("restores the last encoder if a quality switch fails and stops before session disposal", async () => {
    vi.useFakeTimers();
    const server = new FakeCdpServer();
    const conn = new CdpConnection(server.createSocket());
    const session = new CdpSession(conn, "restore");
    server.onCommand("Page.startScreencast", ({ params }) => {
      if (params?.quality === 55) {
        throw new Error("quality switch failed");
      }
      return {};
    });
    const sc = new ScreencastController(session);
    await sc.attachViewer("viewer", { onFrame: () => {} });
    sc.notifyMotionActivity();
    await vi.advanceTimersByTimeAsync(1);
    expect(sc.stats()).toMatchObject({ running: true, currentQuality: 85 });
    sc.dispose();
    session.dispose();
    expect(
      server.calls
        .filter((c) => c.method === "Page.startScreencast")
        .map((c) => c.params?.quality),
    ).toEqual([85, 55, 85]);
    expect(server.calls.at(-1)?.method).toBe("Page.stopScreencast");
    conn.close();
  });

  it("acks every oversized frame but only steps down once per encoder", async () => {
    vi.useFakeTimers();
    const server = new FakeCdpServer();
    const conn = new CdpConnection(server.createSocket());
    const session = new CdpSession(conn, "burst");
    const sc = new ScreencastController(session, { maxFrameBytes: 16 });
    await sc.attachViewer("viewer", {
      viewport: { width: 800, height: 600, dpr: 2 },
      onFrame: () => {},
    });
    for (let i = 0; i < 6; i++) {
      server.emitEvent(
        "Page.screencastFrame",
        { data: "A".repeat(32), sessionId: i },
        "burst",
      );
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(
      server.calls.filter((c) => c.method === "Page.screencastFrameAck"),
    ).toHaveLength(6);
    expect(
      server.calls
        .filter((c) => c.method === "Page.startScreencast")
        .map((c) => c.params?.quality),
    ).toEqual([85, 70]);
    expect(sc.stats().currentQuality).toBe(70);
    sc.onNavigation();
    await vi.advanceTimersByTimeAsync(1);
    expect(server.calls.at(-1)?.params?.quality).toBe(85);
    sc.dispose();
    session.dispose();
    conn.close();
  });

  it("does not mutate viewport when setDeviceMetricsOverride fails and restores limitToCssPixels on fallback", async () => {
    vi.useFakeTimers();
    const server = new FakeCdpServer();
    const conn = new CdpConnection(server.createSocket());
    const session = new CdpSession(conn, "vp-fallback");
    const sc = new ScreencastController(session, {
      highQuality: 35,
      lowQuality: 35,
      minQuality: 35,
      maxFrameBytes: 16,
      initialViewport: { width: 800, height: 600, dpr: 2 },
    });

    // 1. Failing Emulation.setDeviceMetricsOverride must leave currentViewport unchanged.
    server.onCommand("Emulation.setDeviceMetricsOverride", () => {
      throw new Error("override rejected");
    });
    await expect(
      sc.setViewport({ width: 1024, height: 768, dpr: 1 }),
    ).rejects.toThrow("override rejected");
    expect(sc.currentViewport()).toEqual({ width: 800, height: 600, dpr: 2 });

    // 2. Attach at dpr=2 (maxWidth=1600), fail the first CSS-pixel fallback (maxWidth=800),
    // then emit another oversized frame — controller must retry maxWidth=800 instead of staying stuck!
    server.onCommand("Emulation.setDeviceMetricsOverride", () => ({}));
    let cssFallbackAttempts = 0;
    server.onCommand("Page.startScreencast", ({ params }) => {
      if (params?.maxWidth === 800) {
        cssFallbackAttempts += 1;
        if (cssFallbackAttempts === 1) {
          throw new Error("transient css-pixel start failure");
        }
      }
      return {};
    });

    await sc.attachViewer("viewer", { onFrame: () => {} });
    server.emitEvent(
      "Page.screencastFrame",
      { data: "A".repeat(32), sessionId: 1 },
      "vp-fallback",
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(cssFallbackAttempts).toBe(1);

    // Emit another oversized frame: since first CSS-pixel switch fell back to dpr=2, it must retry!
    server.emitEvent(
      "Page.screencastFrame",
      { data: "A".repeat(32), sessionId: 2 },
      "vp-fallback",
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(cssFallbackAttempts).toBe(2);

    sc.dispose();
    session.dispose();
    conn.close();
  });

  it("falls back to CSS resolution only when even minimum quality exceeds the frame budget", async () => {
    const server = new FakeCdpServer();
    const conn = new CdpConnection(server.createSocket());
    const session = new CdpSession(conn, "retina");
    const sc = new ScreencastController(session, {
      maxFrameBytes: 16,
      minQuality: 35,
      highQuality: 35,
    });
    const frames: ScreencastFrame[] = [];
    try {
      await sc.attachViewer("viewer", {
        viewport: { width: 800, height: 600, dpr: 2 },
        onFrame: (frame) => {
          frames.push(frame);
        },
      });
      server.emitEvent(
        "Page.screencastFrame",
        { data: "A".repeat(32), sessionId: 1 },
        "retina",
      );
      await vi.waitFor(() => {
        expect(
          server.calls.findLast(
            (call) => call.method === "Page.startScreencast",
          )?.params,
        ).toMatchObject({ maxWidth: 800, maxHeight: 600 });
      });
      server.emitEvent(
        "Page.screencastFrame",
        { data: "ok", sessionId: 2 },
        "retina",
      );
      expect(frames).toMatchObject([
        { dataBase64: "ok", width: 800, height: 600 },
      ]);
      await sc.updateViewport("viewer", { width: 640, height: 480, dpr: 2 });
      expect(
        server.calls.findLast((call) => call.method === "Page.startScreencast")
          ?.params,
      ).toMatchObject({ maxWidth: 1280, maxHeight: 960 });
    } finally {
      sc.dispose();
      session.dispose();
      conn.close();
    }
  });

  it("cancels stale #onSettled screenshot when motion resumes mid-flight and isolates throwing viewers", async () => {
    vi.useFakeTimers();
    const screenshotGate = Promise.withResolvers<void>();
    const server = new FakeCdpServer();
    server.onCommand("Page.captureScreenshot", async () => {
      await screenshotGate.promise;
      return { data: "STALE_SETTLE" };
    });

    const conn = new CdpConnection(server.createSocket());
    const session = new CdpSession(conn, "sess-race");
    const sc = new ScreencastController(session, {
      highQuality: 85,
      lowQuality: 55,
      settleMs: 200,
    });

    const healthyFrames: ScreencastFrame[] = [];
    await sc.attachViewer("bad-viewer", {
      onFrame: () => {
        throw new Error("viewer crash");
      },
    });
    await sc.attachViewer("good-viewer", {
      onFrame: (frame) => {
        healthyFrames.push(frame);
        sc.ackFrame("good-viewer", frame.seq);
      },
    });

    // Trigger motion -> drop quality -> let settle timer fire and pause inside captureScreenshot
    sc.notifyMotionActivity();
    await vi.advanceTimersByTimeAsync(200);
    // New motion arrives BEFORE captureScreenshot resolves
    sc.notifyMotionActivity();
    screenshotGate.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Stale settle frame must NOT be delivered
    expect(healthyFrames.map((f) => f.dataBase64)).not.toContain(
      "STALE_SETTLE",
    );

    // Throwing bad-viewer must not prevent good-viewer from receiving frames
    server.emitEvent(
      "Page.screencastFrame",
      { data: "FRESH_FRAME", sessionId: 9 },
      "sess-race",
    );
    expect(healthyFrames.map((f) => f.dataBase64)).toContain("FRESH_FRAME");

    sc.dispose();
    session.dispose();
    conn.close();
  });
});
