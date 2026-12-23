/**
 * On-demand, multi-viewer, ack-gated backpressure Screencast controller.
 * - Zero encoding when no viewers are attached (never starts `Page.startScreencast`).
 * - Strict per-viewer `inFlight` single-frame ack gate; frames overwriting an
 *   un-delivered pending slot are dropped and counted accurately so WS/SSH channels
 *   never bloat.
 * - Dynamic quality drop during scroll/high-frequency activity (`55`) with a crisp
 *   settlement frame (`85`) after calm (`300ms`), guarded by a monotonic epoch.
 * - Enforces a `< 256 KB` per-frame budget via adaptive quality step-down.
 */

import type { CdpSession } from "./cdp-session";
import { readNumber, readRecord, readString } from "./json-guards";
import type {
  ScreencastAttachOptions,
  ScreencastFrame,
  ScreencastStats,
  Viewport,
} from "./types";

export const DEFAULT_MAX_FRAME_BYTES = 256 * 1024;

export interface ScreencastControllerOptions {
  readonly highQuality?: number;
  readonly lowQuality?: number;
  readonly minQuality?: number;
  readonly maxFrameBytes?: number;
  readonly settleMs?: number;
  readonly burstWindowMs?: number;
  readonly burstFrameThreshold?: number;
  readonly initialViewport?: Viewport;
  readonly now?: () => number;
}

interface ViewerState {
  readonly id: string;
  viewport: Viewport;
  readonly onFrame: (frame: ScreencastFrame) => void;
  inFlight: boolean;
  inFlightSeq: number;
  pendingFrame: Omit<ScreencastFrame, "seq"> | null;
}

const DEFAULT_VIEWPORT: Viewport = { width: 1280, height: 800, dpr: 1 };

function normalizeViewport(raw: Viewport): Viewport | null {
  if (
    !Number.isFinite(raw.width) ||
    !Number.isFinite(raw.height) ||
    !Number.isFinite(raw.dpr) ||
    raw.width <= 0 ||
    raw.height <= 0 ||
    raw.dpr <= 0
  ) {
    return null;
  }
  return {
    width: Math.max(1, Math.round(raw.width)),
    height: Math.max(1, Math.round(raw.height)),
    dpr: Math.max(0.5, Math.min(4, raw.dpr)),
  };
}

function estimateBase64DecodedBytes(base64: string): number {
  return Math.floor((base64.length * 3) / 4);
}

export class ScreencastController {
  readonly #session: CdpSession;
  readonly #highQuality: number;
  readonly #lowQuality: number;
  readonly #minQuality: number;
  readonly #maxFrameBytes: number;
  readonly #settleMs: number;
  readonly #burstWindowMs: number;
  readonly #burstFrameThreshold: number;
  readonly #now: () => number;
  readonly #viewers = new Map<string, ViewerState>();
  readonly #unsubFrame: () => void;

  #viewport: Viewport;
  #running = false;
  #currentQuality: number;
  #nextSeq = 1;
  #droppedFrames = 0;
  #deliveredFrames = 0;
  #motionEpoch = 0;
  #lastFrameBody: Omit<ScreencastFrame, "seq"> | null = null;
  #recentFrameTimestamps: number[] = [];
  #settleTimer: ReturnType<typeof setTimeout> | null = null;
  #disposed = false;

  public constructor(
    session: CdpSession,
    options: ScreencastControllerOptions = {},
  ) {
    this.#session = session;
    this.#highQuality = options.highQuality ?? 85;
    this.#lowQuality = options.lowQuality ?? 55;
    this.#minQuality = options.minQuality ?? 35;
    this.#maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.#settleMs = options.settleMs ?? 300;
    this.#burstWindowMs = options.burstWindowMs ?? 250;
    this.#burstFrameThreshold = options.burstFrameThreshold ?? 3;
    this.#viewport =
      (options.initialViewport !== undefined
        ? normalizeViewport(options.initialViewport)
        : null) ?? DEFAULT_VIEWPORT;
    this.#currentQuality = this.#highQuality;
    this.#now = options.now ?? ((): number => Date.now());

    this.#unsubFrame = this.#session.onEvent(
      "Page.screencastFrame",
      (params) => {
        this.#handleIncomingFrame(params);
      },
    );
  }

  public stats(): ScreencastStats {
    return {
      viewerCount: this.#viewers.size,
      running: this.#running,
      currentQuality: this.#currentQuality,
      droppedFrames: this.#droppedFrames,
      deliveredFrames: this.#deliveredFrames,
    };
  }

  public viewerCount(): number {
    return this.#viewers.size;
  }

  public currentViewport(): Viewport {
    return this.#viewport;
  }

  public async attachViewer(
    viewerId: string,
    options: ScreencastAttachOptions,
  ): Promise<void> {
    if (this.#disposed) {
      return;
    }
    const normalized =
      options.viewport !== undefined
        ? normalizeViewport(options.viewport)
        : null;
    const viewport = normalized ?? this.#viewport;
    const viewportChanged =
      normalized !== null &&
      (normalized.width !== this.#viewport.width ||
        normalized.height !== this.#viewport.height ||
        normalized.dpr !== this.#viewport.dpr);

    const viewer: ViewerState = {
      id: viewerId,
      viewport,
      onFrame: options.onFrame,
      inFlight: false,
      inFlightSeq: 0,
      pendingFrame: null,
    };
    this.#viewers.set(viewerId, viewer);

    if (normalized !== null) {
      await this.#applyViewport(viewport);
    }

    if (!this.#running) {
      this.#currentQuality = this.#highQuality;
      await this.#startScreencast(this.#currentQuality);
    } else if (viewportChanged) {
      this.#motionEpoch += 1;
      await this.#startScreencast(this.#currentQuality);
    } else if (this.#lastFrameBody !== null) {
      // Immediately hydrate a newly joined viewer on static pages so it isn't blank.
      this.#deliverToViewer(viewer, this.#lastFrameBody);
    }
  }

  public async updateViewport(
    viewerId: string,
    rawViewport: Viewport,
  ): Promise<void> {
    if (this.#disposed) {
      return;
    }
    const viewer = this.#viewers.get(viewerId);
    if (viewer === undefined) {
      return;
    }
    const viewport = normalizeViewport(rawViewport);
    if (viewport === null) {
      return;
    }
    viewer.viewport = viewport;
    this.#motionEpoch += 1;
    await this.#applyViewport(viewport);
    if (this.#running) {
      await this.#startScreencast(this.#currentQuality);
    }
  }

  public async detachViewer(viewerId: string): Promise<void> {
    const existed = this.#viewers.delete(viewerId);
    if (!existed) {
      return;
    }
    if (this.#viewers.size === 0) {
      this.#motionEpoch += 1;
      this.#clearSettleTimer();
      this.#lastFrameBody = null;
      if (this.#running) {
        this.#running = false;
        this.#currentQuality = this.#highQuality;
        if (!this.#session.isClosed()) {
          try {
            await this.#session.sendBypass("Page.stopScreencast");
          } catch {
            // Ignore disconnect race on stop
          }
        }
      }
      return;
    }

    // Restore the most recently remaining viewer's viewport if it differs.
    const remaining = [...this.#viewers.values()];
    const fallbackViewer = remaining.at(-1);
    if (
      fallbackViewer !== undefined &&
      (fallbackViewer.viewport.width !== this.#viewport.width ||
        fallbackViewer.viewport.height !== this.#viewport.height ||
        fallbackViewer.viewport.dpr !== this.#viewport.dpr)
    ) {
      this.#motionEpoch += 1;
      await this.#applyViewport(fallbackViewer.viewport);
      if (this.#running) {
        await this.#startScreencast(this.#currentQuality);
      }
    }
  }

  public ackFrame(viewerId: string, seq: number): void {
    const viewer = this.#viewers.get(viewerId);
    if (viewer === undefined) {
      return;
    }
    if (!viewer.inFlight || viewer.inFlightSeq !== seq) {
      return;
    }
    viewer.inFlight = false;
    const queued = viewer.pendingFrame;
    if (queued !== null) {
      viewer.pendingFrame = null;
      this.#deliverToViewer(viewer, queued);
    }
  }

  /**
   * Notifies the controller of interactive motion (e.g. wheel scroll) so it
   * immediately drops quality for low-latency responsiveness and schedules a
   * crisp frame once input settles.
   */
  public notifyMotionActivity(): void {
    if (this.#disposed || !this.#running) {
      return;
    }
    this.#motionEpoch += 1;
    if (this.#currentQuality !== this.#lowQuality) {
      this.#currentQuality = this.#lowQuality;
      void this.#safeStartScreencast(this.#lowQuality);
    }
    this.#armSettleTimer();
  }

  public dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#motionEpoch += 1;
    this.#clearSettleTimer();
    this.#unsubFrame();
    this.#viewers.clear();
    this.#lastFrameBody = null;
    if (this.#running && !this.#session.isClosed()) {
      this.#running = false;
      void this.#safeStopScreencast();
    }
    this.#running = false;
  }

  async #safeStartScreencast(quality: number): Promise<void> {
    try {
      await this.#startScreencast(quality);
    } catch {
      // Ignore transient disconnect
    }
  }

  async #safeStopScreencast(): Promise<void> {
    try {
      await this.#session.sendBypass("Page.stopScreencast");
    } catch {
      // Ignore shutdown disconnect
    }
  }

  async #safeAckFrame(frameSessionId: number): Promise<void> {
    try {
      await this.#session.sendBypass("Page.screencastFrameAck", {
        sessionId: frameSessionId,
      });
    } catch {
      // Ignore disconnect race
    }
  }

  async #applyViewport(viewport: Viewport): Promise<void> {
    this.#viewport = viewport;
    if (this.#session.isClosed()) {
      return;
    }
    await this.#session.send("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.dpr,
      mobile: false,
    });
  }

  async #startScreencast(quality: number): Promise<void> {
    if (
      this.#disposed ||
      this.#session.isClosed() ||
      this.#viewers.size === 0
    ) {
      return;
    }
    const maxWidth = Math.max(
      1,
      Math.round(this.#viewport.width * this.#viewport.dpr),
    );
    const maxHeight = Math.max(
      1,
      Math.round(this.#viewport.height * this.#viewport.dpr),
    );
    await this.#session.sendBypass("Page.startScreencast", {
      format: "jpeg",
      quality,
      maxWidth,
      maxHeight,
      everyNthFrame: 1,
    });
    if (this.#hasActiveViewers()) {
      this.#running = true;
    }
  }

  #hasActiveViewers(): boolean {
    return !this.#disposed && this.#viewers.size > 0;
  }

  #isSettledStale(expectedEpoch: number): boolean {
    return (
      this.#disposed ||
      !this.#running ||
      this.#viewers.size === 0 ||
      this.#motionEpoch !== expectedEpoch
    );
  }

  #handleIncomingFrame(params: Record<string, unknown>): void {
    const frameSessionId = readNumber(params, "sessionId");
    if (frameSessionId !== undefined && !this.#session.isClosed()) {
      void this.#safeAckFrame(frameSessionId);
    }

    if (this.#disposed || this.#viewers.size === 0) {
      return;
    }

    const dataBase64 = readString(params, "data");
    if (dataBase64 === undefined || dataBase64.length === 0) {
      return;
    }

    // Adaptively step down quality if a frame exceeds the 256 KB channel budget.
    if (
      estimateBase64DecodedBytes(dataBase64) > this.#maxFrameBytes &&
      this.#currentQuality > this.#minQuality
    ) {
      this.#currentQuality = Math.max(
        this.#minQuality,
        this.#currentQuality - 15,
      );
      void this.#safeStartScreencast(this.#currentQuality);
    }

    const metadata = readRecord(params, "metadata");
    const width =
      (metadata !== undefined
        ? readNumber(metadata, "deviceWidth")
        : undefined) ?? this.#viewport.width;
    const height =
      (metadata !== undefined
        ? readNumber(metadata, "deviceHeight")
        : undefined) ?? this.#viewport.height;

    const nowMs = this.#now();
    this.#trackFrameBurst(nowMs);

    const frameBody: Omit<ScreencastFrame, "seq"> = {
      dataBase64,
      width,
      height,
      quality: this.#currentQuality,
      timestamp: nowMs,
    };
    this.#broadcastFrame(frameBody);
  }

  #broadcastFrame(frameBody: Omit<ScreencastFrame, "seq">): void {
    this.#lastFrameBody = frameBody;
    const snapshot = [...this.#viewers.values()];
    for (const viewer of snapshot) {
      if (!this.#viewers.has(viewer.id)) {
        continue;
      }
      if (!viewer.inFlight) {
        this.#deliverToViewer(viewer, frameBody);
      } else {
        // Count an actual drop only when replacing an un-delivered queued frame.
        if (viewer.pendingFrame !== null) {
          this.#droppedFrames += 1;
        }
        viewer.pendingFrame = frameBody;
      }
    }
  }

  #deliverToViewer(
    viewer: ViewerState,
    frameBody: Omit<ScreencastFrame, "seq">,
  ): void {
    const seq = this.#nextSeq;
    this.#nextSeq += 1;
    viewer.inFlight = true;
    viewer.inFlightSeq = seq;
    this.#deliveredFrames += 1;
    try {
      viewer.onFrame({
        seq,
        ...frameBody,
      });
    } catch {
      // Never let one throwing viewer callback wedge its inFlight gate or block sibling viewers.
      if (viewer.inFlightSeq === seq) {
        viewer.inFlight = false;
      }
    }
  }

  #trackFrameBurst(nowMs: number): void {
    const cutoff = nowMs - this.#burstWindowMs;
    this.#recentFrameTimestamps = this.#recentFrameTimestamps.filter(
      (ts) => ts >= cutoff,
    );
    this.#recentFrameTimestamps.push(nowMs);
    if (this.#recentFrameTimestamps.length >= this.#burstFrameThreshold) {
      this.notifyMotionActivity();
    } else if (this.#currentQuality === this.#lowQuality) {
      this.#armSettleTimer();
    }
  }

  #armSettleTimer(): void {
    this.#clearSettleTimer();
    const armedEpoch = this.#motionEpoch;
    this.#settleTimer = setTimeout(() => {
      this.#settleTimer = null;
      void this.#onSettled(armedEpoch);
    }, this.#settleMs);
    this.#settleTimer.unref();
  }

  #clearSettleTimer(): void {
    if (this.#settleTimer !== null) {
      clearTimeout(this.#settleTimer);
      this.#settleTimer = null;
    }
  }

  async #onSettled(expectedEpoch: number): Promise<void> {
    if (this.#isSettledStale(expectedEpoch)) {
      return;
    }
    this.#currentQuality = this.#highQuality;
    if (this.#session.isClosed()) {
      return;
    }
    try {
      await this.#startScreencast(this.#highQuality);
      if (this.#isSettledStale(expectedEpoch)) {
        return;
      }
      let settleQuality = this.#highQuality;
      let result = await this.#session.sendBypass("Page.captureScreenshot", {
        format: "jpeg",
        quality: settleQuality,
      });
      let dataBase64 = readString(result, "data");
      if (
        dataBase64 !== undefined &&
        estimateBase64DecodedBytes(dataBase64) > this.#maxFrameBytes &&
        settleQuality > this.#lowQuality
      ) {
        settleQuality = this.#lowQuality;
        result = await this.#session.sendBypass("Page.captureScreenshot", {
          format: "jpeg",
          quality: settleQuality,
        });
        dataBase64 = readString(result, "data");
      }
      if (this.#isSettledStale(expectedEpoch)) {
        return;
      }
      if (dataBase64 !== undefined && dataBase64.length > 0) {
        this.#broadcastFrame({
          dataBase64,
          width: this.#viewport.width,
          height: this.#viewport.height,
          quality: settleQuality,
          timestamp: this.#now(),
        });
      }
    } catch {
      // Ignore transient disconnect while settling
    }
  }
}
