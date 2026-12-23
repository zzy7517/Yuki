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
    expect(sc.stats().droppedFrames).toBeGreaterThanOrEqual(2);
    // Burst dropped quality to 55
    expect(sc.stats().currentQuality).toBe(55);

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
});
