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

interface Encoder {
  quality: number;
  maxWidth: number;
  maxHeight: number;
  limitToCssPixels: boolean;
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

function sameViewport(a: Viewport, b: Viewport): boolean {
  return a.width === b.width && a.height === b.height && a.dpr === b.dpr;
}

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

function decodedBase64Bytes(base64: string): number {
  let padding = 0;
  if (base64.endsWith("==")) {
    padding = 2;
  } else if (base64.endsWith("=")) {
    padding = 1;
  }
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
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
  #encoder: Encoder | undefined;
  #streamTail: Promise<void> = Promise.resolve();
  #currentQuality: number;
  #adaptiveMaxQuality: number;
  #limitToCssPixels = false;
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
    this.#adaptiveMaxQuality = this.#highQuality;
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
      running: this.#encoder !== undefined,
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
    const viewportChanged = !sameViewport(viewport, this.#viewport);

    const viewer: ViewerState = {
      id: viewerId,
      viewport,
      onFrame: options.onFrame,
      inFlight: false,
      inFlightSeq: 0,
      pendingFrame: null,
    };
    this.#viewers.set(viewerId, viewer);

    try {
      if (normalized) {
        await this.#applyViewport(viewport);
      }
      if (this.#viewers.get(viewerId) !== viewer) {
        return;
      }
      if (!this.#encoder || viewportChanged) {
        await this.#configureScreencast();
      } else if (this.#lastFrameBody && !viewer.inFlight) {
        this.#deliverToViewer(viewer, this.#lastFrameBody);
      }
    } catch (error) {
      if (this.#viewers.get(viewerId) === viewer) {
        await this.detachViewer(viewerId).catch(() => {});
      }
      throw error;
    }
  }

  /** Apply an override even when no viewer is attached. */
  public async setViewport(rawViewport: Viewport): Promise<void> {
    const viewport = normalizeViewport(rawViewport);
    if (this.#disposed || !viewport) {
      return;
    }
    await this.#applyViewport(viewport);
    if (this.#hasActiveViewers()) {
      await this.#configureScreencast();
    }
  }

  public async updateViewport(
    viewerId: string,
    rawViewport: Viewport,
  ): Promise<void> {
    const viewer = this.#viewers.get(viewerId);
    const viewport = normalizeViewport(rawViewport);
    if (!viewer || !viewport) {
      return;
    }
    viewer.viewport = viewport;
    await this.#applyViewport(viewport);
    if (this.#viewers.get(viewerId) === viewer) {
      await this.#configureScreencast();
    }
  }

  public async detachViewer(viewerId: string): Promise<void> {
    if (!this.#viewers.delete(viewerId)) {
      return;
    }
    const remaining = [...this.#viewers.values()].at(-1);
    if (!remaining) {
      this.#resetQuality();
      await this.#tryConfigure();
    } else if (!sameViewport(remaining.viewport, this.#viewport)) {
      await this.setViewport(remaining.viewport);
    }
  }

  public onNavigation(): void {
    // A dense previous page should not pin the next document to low resolution.
    this.#resetQuality();
    if (this.#hasActiveViewers()) {
      void this.#tryConfigure();
    }
  }

  #resetQuality(): void {
    this.#motionEpoch += 1;
    this.#clearSettleTimer();
    this.#limitToCssPixels = false;
    this.#lastFrameBody = null;
    for (const viewer of this.#viewers.values()) {
      viewer.pendingFrame = null;
    }
    this.#recentFrameTimestamps = [];
    this.#adaptiveMaxQuality = this.#highQuality;
    this.#currentQuality = this.#highQuality;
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
    if (this.#disposed || !this.#encoder) {
      return;
    }
    this.#motionEpoch += 1;
    const motionQuality = Math.min(this.#lowQuality, this.#adaptiveMaxQuality);
    if (this.#currentQuality > motionQuality) {
      this.#currentQuality = motionQuality;
      void this.#tryConfigure();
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
    // BrowserTab disposes the CDP session synchronously after this call.
    if (this.#encoder && !this.#session.isClosed()) {
      this.#encoder = undefined;
      void this.#stopOnDispose();
    }
  }

  async #stopOnDispose(): Promise<void> {
    try {
      await this.#session.sendBypass("Page.stopScreencast");
    } catch {
      // Session teardown can complete before the CDP response.
    }
  }

  async #tryConfigure(): Promise<void> {
    try {
      await this.#configureScreencast();
    } catch {
      // Background quality changes have no caller. A later frame can retry.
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
    if (!this.#session.isClosed()) {
      await this.#session.send("Emulation.setDeviceMetricsOverride", {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: viewport.dpr,
        mobile: false,
      });
    }
    if (this.#disposed) {
      return;
    }
    if (!sameViewport(this.#viewport, viewport)) {
      this.#resetQuality();
    }
    this.#viewport = viewport;
  }

  // Chromium requires a stop before a new start. Read the latest desired
  // settings inside the queue so obsolete requests don't restart the encoder.
  async #configureScreencast(): Promise<void> {
    const prior = this.#streamTail;
    const slot = Promise.withResolvers<void>();
    this.#streamTail = slot.promise;
    try {
      await prior;
      if (this.#disposed || this.#session.isClosed()) {
        return;
      }
      const { width, height, dpr } = this.#viewport;
      const scale = this.#limitToCssPixels ? 1 : dpr;
      const desired: Encoder = {
        quality: this.#currentQuality,
        maxWidth: Math.max(1, Math.round(width * scale)),
        maxHeight: Math.max(1, Math.round(height * scale)),
        limitToCssPixels: this.#limitToCssPixels,
      };
      const previous = this.#encoder;
      if (previous) {
        if (
          this.#hasActiveViewers() &&
          previous.quality === desired.quality &&
          previous.maxWidth === desired.maxWidth &&
          previous.maxHeight === desired.maxHeight
        ) {
          return;
        }
        this.#encoder = undefined;
        try {
          await this.#session.sendBypass("Page.stopScreencast");
        } catch (error) {
          this.#restoreEncoder(previous);
          throw error;
        }
      }
      if (!this.#hasActiveViewers() || this.#session.isClosed()) {
        return;
      }
      this.#recentFrameTimestamps = [];
      try {
        await this.#startEncoder(desired);
      } catch (error) {
        // A failed replacement must not leave existing viewers without frames.
        if (
          !previous ||
          !this.#hasActiveViewers() ||
          this.#session.isClosed()
        ) {
          throw error;
        }
        await this.#startEncoder(previous);
        this.#currentQuality = previous.quality;
        this.#limitToCssPixels = previous.limitToCssPixels;
      }
    } finally {
      slot.resolve();
    }
  }

  #restoreEncoder(previous: Encoder): void {
    if (!this.#disposed) {
      this.#encoder = previous;
      this.#currentQuality = previous.quality;
      this.#limitToCssPixels = previous.limitToCssPixels;
    }
  }

  async #startEncoder(encoder: Encoder): Promise<void> {
    // Frames and disposal can arrive before the CDP reply.
    this.#encoder = encoder;
    try {
      await this.#session.sendBypass("Page.startScreencast", {
        format: "jpeg",
        quality: encoder.quality,
        maxWidth: encoder.maxWidth,
        maxHeight: encoder.maxHeight,
        everyNthFrame: 1,
      });
    } catch (error) {
      this.#encoder = undefined;
      throw error;
    }
  }

  #hasActiveViewers(): boolean {
    return !this.#disposed && this.#viewers.size > 0;
  }

  #isSettledStale(expectedEpoch: number): boolean {
    return (
      this.#disposed ||
      !this.#encoder ||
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

    // Hard-enforce the 256 KiB per-frame channel budget: never broadcast oversized
    // frames (which would be rejected downstream without ack and deadlock inFlight).
    if (decodedBase64Bytes(dataBase64) > this.#maxFrameBytes) {
      this.#droppedFrames += 1;
      // Several oversized frames may be in transit from the same encoder.
      if (!this.#encoder || this.#encoder.quality !== this.#currentQuality) {
        return;
      }
      const nextQuality = Math.max(this.#minQuality, this.#currentQuality - 15);
      this.#adaptiveMaxQuality = Math.min(
        this.#adaptiveMaxQuality,
        nextQuality,
      );
      if (nextQuality < this.#currentQuality) {
        this.#currentQuality = nextQuality;
        void this.#tryConfigure();
      } else if (this.#viewport.dpr > 1 && !this.#limitToCssPixels) {
        // Dense images can exceed the wire budget even at minimum quality.
        this.#limitToCssPixels = true;
        void this.#tryConfigure();
      }
      return;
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
    if (decodedBase64Bytes(frameBody.dataBase64) > this.#maxFrameBytes) {
      this.#droppedFrames += 1;
      return;
    }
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
    const motionQuality = Math.min(this.#lowQuality, this.#adaptiveMaxQuality);
    if (this.#recentFrameTimestamps.length >= this.#burstFrameThreshold) {
      this.notifyMotionActivity();
    } else if (
      this.#currentQuality <= motionQuality &&
      this.#currentQuality < this.#adaptiveMaxQuality
    ) {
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
    const targetQuality = this.#adaptiveMaxQuality;
    this.#currentQuality = targetQuality;
    if (this.#session.isClosed()) {
      return;
    }
    try {
      await this.#configureScreencast();
      if (this.#isSettledStale(expectedEpoch)) {
        return;
      }
      // A one-off still image can need a different quality from the stream.
      const qualities = new Set([
        targetQuality,
        Math.min(targetQuality, this.#lowQuality),
        this.#minQuality,
      ]);
      for (const quality of qualities) {
        const result = await this.#session.sendBypass(
          "Page.captureScreenshot",
          { format: "jpeg", quality },
        );
        if (this.#isSettledStale(expectedEpoch)) {
          return;
        }
        const dataBase64 = readString(result, "data");
        if (dataBase64 === undefined || dataBase64 === "") {
          return;
        }
        if (decodedBase64Bytes(dataBase64) > this.#maxFrameBytes) {
          continue;
        }
        this.#broadcastFrame({
          dataBase64,
          width: this.#viewport.width,
          height: this.#viewport.height,
          quality,
          timestamp: this.#now(),
        });
        return;
      }
      this.#droppedFrames++;
    } catch {
      // Ignore transient disconnect while settling
    }
  }
}
