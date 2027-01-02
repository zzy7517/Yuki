/**
 * Bidirectional zero-inspection frame splice between a client leg and a host data leg.
 *
 * Enforces explicit per-direction backpressure watermarks, hard byte/frame queue caps, a shared
 * process-wide byte budget, and wedged-link stall detection (closing with 4429 when a paused
 * direction drains slower than the minimum threshold over the stall window).
 */
import { transport } from "@yuki/native/transport";
import {
  CLOSED,
  OPEN,
  CONNECTING,
  unref,
  type RawData,
  type RelaySocket,
} from "./socket";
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
  readonly source: RelaySocket;
  readonly target: RelaySocket;
  readonly queue: (QueuedFrame | undefined)[];
  queueHead: number;
  queuedBytes: number;
  paused: boolean;
  stallSince: number | null;
  drainedBytesDuringStall: number;
  lastBufferedAmount: number;
}

function queuedCount(dir: DirectionState): number {
  return dir.queue.length - dir.queueHead;
}

const FORWARDED_HOST_AUTH_REASONS: ReadonlySet<string> = new Set([
  "device_revoked",
  "bad_device_signature",
  "invalid_pair_nonce",
  "transcript_mismatch",
]);

/** Only forward explicit Host authentication failures; map everything else to peer_closed. */
export function resolveSpliceClose(
  fromHost: boolean,
  code: number,
  reason: string,
): { readonly code: number; readonly reason: string } {
  if (
    fromHost &&
    code === RelayCloseCode.BadCredential &&
    FORWARDED_HOST_AUTH_REASONS.has(reason)
  ) {
    return { code, reason };
  }
  return { code: RelayCloseCode.PeerGone, reason: "peer_closed" };
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return Buffer.from(data);
}

function creditDrain(dir: DirectionState): void {
  const buffered = dir.target.bufferedAmount;
  if (dir.paused && buffered < dir.lastBufferedAmount) {
    dir.drainedBytesDuringStall += dir.lastBufferedAmount - buffered;
  }
}

const closeSocket = (
  socket: RelaySocket,
  code: number,
  reason: string,
): void => {
  if (socket.readyState === OPEN || socket.readyState === CONNECTING) {
    try {
      socket.close(code, reason);
    } catch {
      socket.terminate();
    }
    const force = setTimeout(() => {
      if (socket.readyState !== CLOSED) {
        socket.terminate();
      }
    }, 1000);
    unref(force);
  }
};

/**
 * Bind two open WebSockets into a pure frame-forwarding splice.
 * Closing or failing either side terminates both cleanly.
 */
export function spliceSockets(
  clientLeg: RelaySocket,
  hostLeg: RelaySocket,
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
      queueHead: 0,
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
      queueHead: 0,
      queuedBytes: 0,
      paused: false,
      stallSince: null,
      drainedBytesDuringStall: 0,
      lastBufferedAmount: clientLeg.bufferedAmount,
    },
  ];

  let closed = false;
  const isClosed = (): boolean => closed;
  let flushTimer: ReturnType<typeof setInterval> | undefined = undefined;

  const needsFlush = (): boolean =>
    directions.some((dir) => queuedCount(dir) > 0 || dir.paused);

  const stopFlushTimer = (): void => {
    if (flushTimer !== undefined) {
      clearInterval(flushTimer);
      flushTimer = undefined;
    }
  };

  const pauseDirection = (dir: DirectionState): void => {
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
      dir.queueHead = 0;
      dir.queuedBytes = 0;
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

  function send(dir: DirectionState, data: Buffer, isBinary: boolean): void {
    try {
      dir.target.send(data, { binary: isBinary });
      dir.lastBufferedAmount = dir.target.bufferedAmount;
    } catch {
      endBoth(RelayCloseCode.PeerGone, "send_failed");
    }
  }

  function flow(dir: DirectionState, now: number): void {
    const action = transport.yuki_relay_flow(
      Number(dir.paused),
      dir.queuedBytes + dir.target.bufferedAmount,
      lowWater,
      highWater,
      dir.stallSince === null ? 0 : now - dir.stallSince,
      dir.drainedBytesDuringStall,
      stallWindowMs,
      stallMinBps,
    );
    switch (action) {
      case 0:
        break;
      case 1:
        pauseDirection(dir);
        break;
      case 2:
        dir.paused = false;
        dir.stallSince = null;
        dir.drainedBytesDuringStall = 0;
        dir.source.resume();
        break;
      case 3:
        dir.stallSince = now;
        dir.drainedBytesDuringStall = 0;
        break;
      case 4:
      default:
        endBoth(RelayCloseCode.OverloadedOrWedged, "wedged_relay_link");
        break;
    }
  }

  const onFlushTick = (): void => {
    if (closed) {
      return;
    }
    const now = Date.now();
    for (const dir of directions) {
      creditDrain(dir);
      while (
        dir.queueHead < dir.queue.length &&
        dir.target.readyState === OPEN &&
        dir.target.bufferedAmount < highWater
      ) {
        const frame = dir.queue[dir.queueHead];
        dir.queue[dir.queueHead] = undefined;
        dir.queueHead += 1;
        if (frame === undefined) {
          break;
        }
        dir.queuedBytes -= frame.data.byteLength;
        options.budget.usedBytes -= frame.data.byteLength;
        send(dir, frame.data, frame.isBinary);
        if (isClosed()) {
          return;
        }
      }
      if (dir.queueHead === dir.queue.length) {
        dir.queue.length = 0;
        dir.queueHead = 0;
      } else if (dir.queueHead >= 64 && dir.queueHead * 2 >= dir.queue.length) {
        const remaining = dir.queue.length - dir.queueHead;
        for (let i = 0; i < remaining; i += 1) {
          dir.queue[i] = dir.queue[dir.queueHead + i];
        }
        dir.queue.length = remaining;
        dir.queueHead = 0;
      }
      dir.lastBufferedAmount = dir.target.bufferedAmount;
      flow(dir, now);
      if (isClosed()) {
        return;
      }
    }
    if (!needsFlush()) {
      stopFlushTimer();
    }
  };

  const ensureFlushTimer = (): void => {
    if (closed || flushTimer !== undefined) {
      return;
    }
    flushTimer = setInterval(onFlushTick, 25);
    unref(flushTimer);
  };

  for (const dir of directions) {
    dir.source.on("message", (raw, isBinary) => {
      if (isClosed()) {
        return;
      }
      const data = toBuffer(raw);
      // With no queued or buffered bytes, immediate forwarding consumes
      // no budget. Ask Blood only when pressure changes or a leg is closing.
      const open = dir.target.readyState === OPEN;
      const buffered = dir.target.bufferedAmount;
      const pendingFrames = queuedCount(dir);
      const action =
        open && buffered === 0 && pendingFrames === 0 && highWater > 0
          ? 0
          : transport.yuki_relay_queue(
              Number(open),
              buffered,
              highWater,
              pendingFrames,
              dir.queuedBytes,
              data.byteLength,
              maxQueueFrames,
              maxQueueBytes,
              options.budget.maxBytes - options.budget.usedBytes,
            );
      if (action === 0) {
        if (dir.paused) {
          creditDrain(dir);
        }
        send(dir, data, isBinary);
        if (dir.lastBufferedAmount === 0 || isClosed()) {
          return;
        }
      } else if (action === 1) {
        dir.queue.push({ data, isBinary });
        dir.queuedBytes += data.byteLength;
        options.budget.usedBytes += data.byteLength;
        ensureFlushTimer();
      } else {
        endBoth(RelayCloseCode.OverloadedOrWedged, "backpressure_limit");
        return;
      }
      if (!dir.paused) {
        flow(dir, 0);
      }
    });

    dir.source.on("close", (code, detail) => {
      // A host may report a terminal authentication failure. Never forward
      // arbitrary peer text or local connector codes through the relay.
      const resolved = resolveSpliceClose(
        dir.source === hostLeg,
        code,
        detail.toString("utf8"),
      );
      endBoth(resolved.code, resolved.reason);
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
