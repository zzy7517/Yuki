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
  lastBufferedAmount: number;
}

function toBuffer(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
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
      lastBufferedAmount: hostLeg.bufferedAmount,
    },
    {
      source: hostLeg,
      target: clientLeg,
      queue: [],
      queuedBytes: 0,
      paused: false,
      stallSince: null,
      drainedBytesDuringStall: 0,
      lastBufferedAmount: clientLeg.bufferedAmount,
    },
  ];

  let closed = false;
  const isClosed = (): boolean => closed;
  let flushTimer: ReturnType<typeof setInterval> | undefined;

  const needsFlush = (): boolean =>
    directions.some((dir) => dir.queue.length > 0 || dir.paused);

  const stopFlushTimer = (): void => {
    if (flushTimer !== undefined) {
      clearInterval(flushTimer);
      flushTimer = undefined;
    }
  };

  const pauseDirection = (dir: DirectionState): void => {
    if (dir.paused) {
      return;
    }
    dir.paused = true;
    dir.stallSince = Date.now();
    dir.drainedBytesDuringStall = 0;
    dir.lastBufferedAmount = dir.target.bufferedAmount;
    dir.source.pause();
    ensureFlushTimer();
  };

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
        if (socket.readyState !== WebSocket.CLOSED) {
          socket.terminate();
        }
      }, 1000);
      force.unref();
    }
  };

  const endBoth = (code: number, reason: string): void => {
    if (closed) {
      return;
    }
    closed = true;
    stopFlushTimer();
    releaseQueues();
    closeSocket(clientLeg, code, reason);
    closeSocket(hostLeg, code, reason);
    options.onClose?.(reason);
  };

  const drainDirection = (dir: DirectionState): void => {
    if (closed) {
      return;
    }
    const beforeBuffered = dir.target.bufferedAmount;
    if (dir.stallSince !== null && beforeBuffered < dir.lastBufferedAmount) {
      dir.drainedBytesDuringStall += dir.lastBufferedAmount - beforeBuffered;
    }

    while (dir.queue.length > 0 && dir.target.readyState === WebSocket.OPEN) {
      if (dir.target.bufferedAmount >= highWater) {
        break;
      }
      const frame = dir.queue.shift();
      if (frame === undefined) {
        break;
      }
      dir.queuedBytes -= frame.data.byteLength;
      options.budget.usedBytes = Math.max(
        0,
        options.budget.usedBytes - frame.data.byteLength,
      );
      try {
        dir.target.send(frame.data, { binary: frame.isBinary });
      } catch {
        endBoth(RelayCloseCode.PeerGone, "send_failed");
        return;
      }
    }

    dir.lastBufferedAmount = dir.target.bufferedAmount;
    const totalBacklog = dir.queuedBytes + dir.target.bufferedAmount;
    if (dir.paused && totalBacklog <= lowWater) {
      dir.paused = false;
      dir.stallSince = null;
      dir.drainedBytesDuringStall = 0;
      dir.source.resume();
    } else if (!dir.paused && totalBacklog >= highWater) {
      pauseDirection(dir);
    }
  };

  const onFlushTick = (): void => {
    if (closed) {
      return;
    }
    const now = Date.now();
    for (const dir of directions) {
      drainDirection(dir);
      if (isClosed()) {
        return;
      }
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
    if (!closed && !needsFlush()) {
      stopFlushTimer();
    }
  };

  const ensureFlushTimer = (): void => {
    if (closed || flushTimer !== undefined) {
      return;
    }
    flushTimer = setInterval(onFlushTick, 25);
    flushTimer.unref();
  };

  for (const dir of directions) {
    dir.source.on("message", (raw, isBinary) => {
      if (closed) {
        return;
      }
      const buf = toBuffer(raw);
      if (
        dir.queue.length === 0 &&
        dir.target.readyState === WebSocket.OPEN &&
        dir.target.bufferedAmount < highWater
      ) {
        if (
          dir.paused &&
          dir.stallSince !== null &&
          dir.target.bufferedAmount < dir.lastBufferedAmount
        ) {
          dir.drainedBytesDuringStall +=
            dir.lastBufferedAmount - dir.target.bufferedAmount;
        }
        try {
          dir.target.send(buf, { binary: isBinary });
        } catch {
          endBoth(RelayCloseCode.PeerGone, "send_failed");
          return;
        }
        dir.lastBufferedAmount = dir.target.bufferedAmount;
        if (dir.target.bufferedAmount >= highWater) {
          pauseDirection(dir);
        }
        return;
      }
      if (
        dir.queue.length + 1 > maxQueueFrames ||
        dir.queuedBytes + buf.byteLength > maxQueueBytes ||
        options.budget.usedBytes + buf.byteLength > options.budget.maxBytes
      ) {
        endBoth(RelayCloseCode.OverloadedOrWedged, "backpressure_limit");
        return;
      }
      dir.queue.push({ data: buf, isBinary });
      dir.queuedBytes += buf.byteLength;
      options.budget.usedBytes += buf.byteLength;
      if (dir.queuedBytes + dir.target.bufferedAmount >= highWater) {
        pauseDirection(dir);
      } else {
        ensureFlushTimer();
      }
    });

    dir.source.on("close", () => {
      endBoth(RelayCloseCode.PeerGone, "peer_closed");
    });
    dir.source.on("error", () => {
      endBoth(RelayCloseCode.PeerGone, "peer_error");
    });
  }

  return {
    close: (code = RelayCloseCode.PeerGone, reason = "closed") => {
      endBoth(code, reason);
    },
  };
}
