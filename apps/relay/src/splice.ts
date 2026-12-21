/**
 * Bidirectional zero-inspection frame splice between a client leg and a host data leg.
 *
 * Enforces explicit per-direction backpressure watermarks, hard byte/frame queue caps, a shared
 * process-wide byte budget, and wedged-link stall detection (closing with 4429 when a paused
 * direction drains slower than the minimum threshold over the stall window).
 */
import { WebSocket } from "ws";
import { RELAY_LIMITS, RelayCloseCode } from "@yuki/relay-contract";

export interface SpliceBudget {
  usedBytes: number;
  readonly maxBytes: number;
}

export interface SpliceOptions {
  readonly lowWaterBytes?: number;
  readonly highWaterBytes?: number;
  readonly maxQueueBytes?: number;
  readonly maxQueueFrames?: number;
  readonly stallWindowMs?: number;
  readonly stallMinBytesPerSec?: number;
  readonly budget: SpliceBudget;
  readonly onClose?: (reason: string) => void;
}

interface QueuedFrame {
  readonly data: Buffer;
  readonly isBinary: boolean;
}

interface DirectionState {
  readonly source: WebSocket;
  readonly target: WebSocket;
  readonly queue: QueuedFrame[];
  queuedBytes: number;
  paused: boolean;
  stallSince: number | null;
  drainedBytesDuringStall: number;
}

function toBuffer(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/**
 * Bind two open WebSockets into a pure frame-forwarding splice.
 * Closing or failing either side terminates both cleanly.
 */
export function spliceSockets(
  clientLeg: WebSocket,
  hostLeg: WebSocket,
  options: SpliceOptions,
): { close: (code?: number, reason?: string) => void } {
  const lowWater = options.lowWaterBytes ?? RELAY_LIMITS.spliceLowWaterBytes;
  const highWater = options.highWaterBytes ?? RELAY_LIMITS.spliceHighWaterBytes;
  const maxQueueBytes =
    options.maxQueueBytes ?? RELAY_LIMITS.spliceMaxQueueBytes;
  const maxQueueFrames =
    options.maxQueueFrames ?? RELAY_LIMITS.spliceMaxQueueFrames;
  const stallWindowMs = options.stallWindowMs ?? RELAY_LIMITS.stallWindowMs;
  const stallMinBps =
    options.stallMinBytesPerSec ?? RELAY_LIMITS.stallMinBytesPerSec;

  const directions: [DirectionState, DirectionState] = [
    {
      source: clientLeg,
      target: hostLeg,
      queue: [],
      queuedBytes: 0,
      paused: false,
      stallSince: null,
      drainedBytesDuringStall: 0,
    },
    {
      source: hostLeg,
      target: clientLeg,
      queue: [],
      queuedBytes: 0,
      paused: false,
      stallSince: null,
      drainedBytesDuringStall: 0,
    },
  ];

  let closed = false;

  const releaseQueues = (): void => {
    for (const dir of directions) {
      options.budget.usedBytes = Math.max(
        0,
        options.budget.usedBytes - dir.queuedBytes,
      );
      dir.queue.length = 0;
      dir.queuedBytes = 0;
    }
  };

  const closeSocket = (
    socket: WebSocket,
    code: number,
    reason: string,
  ): void => {
    if (
      socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING
    ) {
      try {
        socket.close(code, reason);
      } catch {
        socket.terminate();
      }
      const force = setTimeout(() => {
        if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
      }, 1_000);
      force.unref();
    }
  };

  const endBoth = (code: number, reason: string): void => {
    if (closed) return;
    closed = true;
    clearInterval(flushTimer);
    releaseQueues();
    closeSocket(clientLeg, code, reason);
    closeSocket(hostLeg, code, reason);
    options.onClose?.(reason);
  };

  const drainDirection = (dir: DirectionState): void => {
    if (closed) return;
    while (dir.queue.length > 0 && dir.target.readyState === WebSocket.OPEN) {
      if (dir.target.bufferedAmount >= highWater) break;
      const frame = dir.queue.shift()!;
      dir.queuedBytes -= frame.data.byteLength;
      options.budget.usedBytes = Math.max(
        0,
        options.budget.usedBytes - frame.data.byteLength,
      );
      if (dir.stallSince !== null) {
        dir.drainedBytesDuringStall += frame.data.byteLength;
      }
      try {
        dir.target.send(frame.data, { binary: frame.isBinary });
      } catch {
        endBoth(RelayCloseCode.PeerGone, "send_failed");
        return;
      }
    }

    const totalBacklog = dir.queuedBytes + dir.target.bufferedAmount;
    if (dir.paused && totalBacklog <= lowWater) {
      dir.paused = false;
      dir.stallSince = null;
      dir.drainedBytesDuringStall = 0;
      dir.source.resume();
    } else if (!dir.paused && totalBacklog >= highWater) {
      dir.paused = true;
      dir.stallSince = Date.now();
      dir.drainedBytesDuringStall = 0;
      dir.source.pause();
    }
  };

  for (const dir of directions) {
    dir.source.on("message", (raw, isBinary) => {
      if (closed) return;
      const buf = toBuffer(raw);
      if (
        dir.queue.length + 1 > maxQueueFrames ||
        dir.queuedBytes + buf.byteLength > maxQueueBytes ||
        options.budget.usedBytes + buf.byteLength > options.budget.maxBytes
      ) {
        endBoth(RelayCloseCode.OverloadedOrWedged, "backpressure_limit");
        return;
      }
      if (
        dir.queue.length === 0 &&
        dir.target.readyState === WebSocket.OPEN &&
        dir.target.bufferedAmount < highWater
      ) {
        try {
          dir.target.send(buf, { binary: isBinary });
        } catch {
          endBoth(RelayCloseCode.PeerGone, "send_failed");
          return;
        }
        if (dir.target.bufferedAmount >= highWater && !dir.paused) {
          dir.paused = true;
          dir.stallSince = Date.now();
          dir.drainedBytesDuringStall = 0;
          dir.source.pause();
        }
        return;
      }
      dir.queue.push({ data: buf, isBinary });
      dir.queuedBytes += buf.byteLength;
      options.budget.usedBytes += buf.byteLength;
      if (
        !dir.paused &&
        dir.queuedBytes + dir.target.bufferedAmount >= highWater
      ) {
        dir.paused = true;
        dir.stallSince = Date.now();
        dir.drainedBytesDuringStall = 0;
        dir.source.pause();
      }
    });

    dir.source.on("close", () =>
      endBoth(RelayCloseCode.PeerGone, "peer_closed"),
    );
    dir.source.on("error", () =>
      endBoth(RelayCloseCode.PeerGone, "peer_error"),
    );
  }

  const flushTimer = setInterval(() => {
    if (closed) return;
    const now = Date.now();
    for (const dir of directions) {
      drainDirection(dir);
      if (dir.paused && dir.stallSince !== null) {
        const elapsed = now - dir.stallSince;
        if (elapsed >= stallWindowMs) {
          const bps = (dir.drainedBytesDuringStall * 1000) / elapsed;
          if (bps < stallMinBps) {
            endBoth(RelayCloseCode.OverloadedOrWedged, "wedged_relay_link");
            return;
          }
          dir.stallSince = now;
          dir.drainedBytesDuringStall = 0;
        }
      }
    }
  }, 25);
  flushTimer.unref();

  return {
    close: (code = RelayCloseCode.PeerGone, reason = "closed") =>
      endBoth(code, reason),
  };
}
