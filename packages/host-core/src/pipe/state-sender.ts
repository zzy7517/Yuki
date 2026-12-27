/**
 * The state sender: per-socket baselines, and the frames a subscription earns.
 *
 * One job: for each socket that subscribed to a target, send the *smallest* frame that gets
 * it up to date — a snapshot when it holds nothing, a patch when some sections moved, and
 * nothing at all when they did not. The rule lives in `stateDiff`; this file is the
 * bookkeeping around it (which socket holds which revisions, and who is subscribed).
 *
 * It deliberately does not decide *when* to send: a caller that owns a run or a timer calls
 * `push`. Pacing (how often a frame may go out) is the pacer's business, a layer above this.
 */

import type {
  ServerFrame,
  StatePatch,
  StateSnapshot,
} from "@yuki/client-wire-proto";
import { stateDiff } from "@yuki/client-wire-proto";

/** What one subscriber holds, as far as this sender knows. */
interface Baseline {
  revisions: Record<string, string> | undefined;
  /** The event-name filter this subscriber asked for, if any. */
  filter?: string | undefined;
}

interface StateSenderOptions {
  /** Look one target's state up. Undefined means the target shows nothing (any more). */
  snapshot: (target: string) => StateSnapshot | undefined;
  /** Diagnostics: a push for a target nobody has. */
  warn?: (message: string) => void;
  /**
   * Whether subscribing to a target with no state emits a warning (default true).
   * Hosts that intentionally let clients probe optional targets set this to false.
   */
  warnOnMissingState?: boolean;
}

/** One frame, and the socket it is for. The sender decides; the pipe delivers. */
interface AddressedFrame {
  socketId: number;
  frame: ServerFrame;
}

/** One pending frame computed without advancing the baseline until `commit()` runs. */
export interface PendingFrame extends AddressedFrame {
  commit: () => void;
}

export interface StateSender {
  /**
   * A socket wants a target's state. Returns what to send it now (a full snapshot, or
   * nothing when it was already current), and from then on `push` keeps it up to date.
   */
  subscribe: (
    socketId: number,
    target: string,
    filter?: string,
  ) => ServerFrame[];
  /** The event filter a socket asked for on a target. */
  filterOf: (socketId: number, target: string) => string | undefined;
  /** Whether this socket is already subscribed to this target. */
  watches: (socketId: number, target: string) => boolean;
  unsubscribe: (socketId: number, target: string) => void;
  /** Which targets one socket is subscribed to. */
  subscriptions: (socketId: number) => string[];
  /** Say that a target's state may have moved: whoever is behind gets what it is missing. */
  push: (target: string) => AddressedFrame[];
  /** Share a projection only among subscribers ready in this synchronous push. */
  forEachSubscriber: (
    target: string,
    visit: (socketId: number) => void,
  ) => void;
  /**
   * What one socket is owed for one target, right now — the same decision `push` makes,
   * for one subscriber, without advancing its baseline until `commit()` runs. `undefined`
   * when it is current (or not subscribed). This is the seam a frame budget sits on: pacing
   * decides *when* to ask, this decides *what*.
   */
  pending: (socketId: number, target: string) => PendingFrame | undefined;
  /** Clear stored baselines for every subscriber watching `target` (e.g. target unregistered). */
  resetTarget: (target: string) => void;
  /** Every socket watching a target, with the event filter each one asked for. */
  watchersOf: (
    target: string,
  ) => { socketId: number; filter?: string | undefined }[];
  /**
   * How many sockets are watching a target.
   *
   * Deliberately separate from `watchersOf`, which returns the sockets *with their filters*:
   * delivery needs the filter (to decide whether this subscriber wants this event), while
   * "is anybody watching" needs a number.
   */
  watcherCount: (target: string) => number;
  /** Forget a socket (it disconnected). */
  drop: (socketId: number) => void;
}

export function createStateSender(options: StateSenderOptions): StateSender {
  /** socket → target → what that socket holds. */
  const subscriptions = new Map<number, Map<string, Baseline>>();
  let batch:
    | { target: string; snapshot?: StateSnapshot | undefined }
    | undefined = undefined;

  const diffFor = (
    socketId: number,
    target: string,
    version: number,
    snapshot: StateSnapshot,
    held: Baseline,
  ):
    | { addressed: AddressedFrame; nextRevisions: Record<string, string> }
    | undefined => {
    const diff = stateDiff(held.revisions, snapshot);
    if (diff === undefined) return undefined;
    if (diff === "full") {
      return {
        addressed: {
          socketId,
          frame: { type: "state", target, version, snapshot },
        },
        nextRevisions: snapshot.revisions,
      };
    }
    return {
      addressed: {
        socketId,
        frame: { type: "state", target, version, patch: diff },
      },
      nextRevisions: (diff as StatePatch).revisions,
    };
  };

  const frameFor = (
    socketId: number,
    target: string,
    version: number,
    snapshot: StateSnapshot,
    held: Baseline,
  ): AddressedFrame | undefined => {
    const computed = diffFor(socketId, target, version, snapshot, held);
    if (computed === undefined) return undefined;
    held.revisions = computed.nextRevisions;
    return computed.addressed;
  };

  const sender: StateSender = {
    subscribe(socketId, target, filter): ServerFrame[] {
      const held = subscriptions.get(socketId) ?? new Map<string, Baseline>();
      subscriptions.set(socketId, held);
      // Already watching: if it already holds a baseline it is current by construction, so
      // nothing is owed. If its baseline is still undefined (subscribed before registration or
      // reset after unregister), try delivering the initial snapshot now.
      const watching = held.get(target);
      if (watching !== undefined) {
        watching.filter = filter;
        if (watching.revisions !== undefined) return [];
        const snapshot = options.snapshot(target);
        if (snapshot === undefined) return [];
        const addressed = frameFor(socketId, target, 1, snapshot, watching);
        return addressed === undefined ? [] : [addressed.frame];
      }
      const baseline: Baseline = {
        revisions: undefined,
        ...(filter === undefined ? {} : { filter }),
      };
      held.set(target, baseline);
      const snapshot = options.snapshot(target);
      if (snapshot === undefined) {
        if (options.warnOnMissingState !== false)
          options.warn?.(
            `[pipe] subscribe to a target with no state: ${target}`,
          );
        return [];
      }
      const addressed = frameFor(socketId, target, 1, snapshot, baseline);
      return addressed === undefined ? [] : [addressed.frame];
    },

    unsubscribe(socketId, target): void {
      const held = subscriptions.get(socketId);
      held?.delete(target);
      if (held?.size === 0) subscriptions.delete(socketId);
    },

    watches(socketId, target): boolean {
      return subscriptions.get(socketId)?.has(target) === true;
    },

    filterOf(socketId, target): string | undefined {
      return subscriptions.get(socketId)?.get(target)?.filter;
    },

    subscriptions(socketId): string[] {
      return [...(subscriptions.get(socketId)?.keys() ?? [])].sort();
    },

    push(target): AddressedFrame[] {
      const snapshot = options.snapshot(target);
      if (snapshot === undefined) {
        options.warn?.(`[pipe] state push for a target nobody has: ${target}`);
        return [];
      }
      const out: AddressedFrame[] = [];
      for (const [socketId, targets] of subscriptions) {
        const baseline = targets.get(target);
        if (baseline === undefined) continue;
        const addressed = frameFor(socketId, target, 1, snapshot, baseline);
        if (addressed !== undefined) out.push(addressed);
      }
      return out;
    },

    forEachSubscriber(target, visit): void {
      // A nested push supersedes this read. Never restore an older snapshot.
      batch = { target };
      try {
        for (const { socketId } of sender.watchersOf(target)) {
          if (sender.watches(socketId, target)) {
            visit(socketId);
          }
        }
      } finally {
        batch = undefined;
      }
    },

    pending(socketId, target): PendingFrame | undefined {
      const baseline = subscriptions.get(socketId)?.get(target);
      if (baseline === undefined) return undefined;
      const snapshot =
        batch?.target === target
          ? (batch.snapshot ??= options.snapshot(target))
          : options.snapshot(target);
      if (snapshot === undefined) return undefined;
      const computed = diffFor(socketId, target, 1, snapshot, baseline);
      if (computed === undefined) return undefined;
      return {
        ...computed.addressed,
        commit: () => {
          if (subscriptions.get(socketId)?.get(target) === baseline) {
            baseline.revisions = computed.nextRevisions;
          }
        },
      };
    },

    resetTarget(target): void {
      batch = undefined;
      for (const targets of subscriptions.values()) {
        const baseline = targets.get(target);
        if (baseline !== undefined) {
          // An older delivery still in the sink must not commit after this reset.
          targets.set(target, { ...baseline, revisions: undefined });
        }
      }
    },

    watchersOf(target): { socketId: number; filter?: string | undefined }[] {
      const out: { socketId: number; filter?: string | undefined }[] = [];
      for (const [socketId, targets] of subscriptions) {
        const baseline = targets.get(target);
        if (baseline === undefined) continue;
        out.push({
          socketId,
          ...(baseline.filter === undefined ? {} : { filter: baseline.filter }),
        });
      }
      return out.sort((left, right) => left.socketId - right.socketId);
    },

    drop(socketId): void {
      subscriptions.delete(socketId);
    },

    watcherCount(target): number {
      let count = 0;
      for (const targets of subscriptions.values())
        if (targets.has(target)) count += 1;
      return count;
    },
  };
  return sender;
}
