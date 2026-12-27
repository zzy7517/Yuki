/** Viewer registration, frame acknowledgements, backpressure and owner cleanup. */
import {
  BROWSER_MAX_FRAME_BYTES,
  BROWSER_STREAM_ACK_WINDOW,
  fitsBrowserFrameData,
  fitsBrowserViewport,
  type BrowserNodeStreamAckParams,
  type BrowserNodeStreamAckReply,
  type BrowserNodeStreamAttachParams,
  type BrowserNodeStreamAttachReply,
  type BrowserNodeStreamDetachParams,
  type BrowserNodeStreamDetachReply,
} from "@yuki/client-contracts/browser";
import type { ScreencastFrame } from "./types";

import {
  BrowserNodeRunnerError,
  wrapRunnerError,
  toBrowserTabState,
  type TrackedTab,
  type ViewerRecord,
  type BrowserNodeRunner,
} from "./node-contract";
import { NodeActivity, type NodePool } from "./node-pool";

type Streams = Pick<
  BrowserNodeRunner,
  | "streamAttach"
  | "streamDetach"
  | "streamAck"
  | "flushDeferredFrames"
  | "detachOwner"
>;
export function bindStreams(pool: NodePool, activity: NodeActivity): Streams {
  const { options, now, tabs, requireTab } = pool;
  const deliverFrameToViewer = (
    tracked: TrackedTab,
    viewer: ViewerRecord,
    frame: ScreencastFrame,
  ): void => {
    if (tracked.viewers.get(viewer.viewerId) !== viewer) {
      return;
    }
    if (!fitsBrowserFrameData(frame.dataBase64, viewer.maxFrameBytes)) {
      options.log?.(
        "browser",
        "dropped oversized or invalid screencast frame",
        {
          browserId: tracked.browserId,
          viewerId: viewer.viewerId,
          seq: frame.seq,
        },
      );
      queueMicrotask(() => {
        try {
          tracked.engineEntry.engine
            .getTab(tracked.browserId)
            .ackScreencastFrame(viewer.viewerId, frame.seq);
        } catch {
          // Tab may already be closed
        }
      });
      return;
    }

    if (
      options.canDeliverFrame !== undefined &&
      !options.canDeliverFrame({
        browserId: tracked.browserId,
        viewerId: viewer.viewerId,
        ...(viewer.ownerId !== undefined ? { ownerId: viewer.ownerId } : {}),
      })
    ) {
      viewer.deferredFrame = frame;
      return;
    }

    viewer.deferredFrame = null;
    viewer.lastSentSeq = frame.seq;
    viewer.awaitingAckSeq = frame.seq;
    options.onFrame({
      browserId: tracked.browserId,
      viewerId: viewer.viewerId,
      ...(viewer.ownerId !== undefined ? { ownerId: viewer.ownerId } : {}),
      seq: frame.seq,
      jpegBase64: frame.dataBase64,
      width: frame.width,
      height: frame.height,
      timestamp: frame.timestamp,
    });
  };

  return {
    async streamAttach(
      params: BrowserNodeStreamAttachParams & {
        readonly ownerId?: string | number;
      },
    ): Promise<BrowserNodeStreamAttachReply> {
      const tracked = requireTab(params.browserId);
      if (!fitsBrowserViewport(params.viewport)) {
        throw new BrowserNodeRunnerError(
          "bad_request",
          "Viewport dimensions or dpr exceed allowed bounds.",
        );
      }
      const maxFrameBytes = Math.min(
        BROWSER_MAX_FRAME_BYTES,
        Math.max(
          16,
          Math.floor(params.maxFrameBytes ?? BROWSER_MAX_FRAME_BYTES),
        ),
      );
      const tab = tracked.engineEntry.engine.getTab(tracked.browserId);

      if (tracked.viewers.has(params.viewerId)) {
        tracked.viewers.delete(params.viewerId);
        try {
          await tab.detachScreencast(params.viewerId);
        } catch {
          // Ignore prior detach error
        }
      }

      const viewer: ViewerRecord = {
        viewerId: params.viewerId,
        ownerId: params.ownerId,
        maxFrameBytes,
        lastSentSeq: 0,
        awaitingAckSeq: null,
        deferredFrame: null,
      };
      tracked.viewers.set(params.viewerId, viewer);
      tracked.engineEntry.lastActiveAt = now();
      activity.unattendedSince = null;

      try {
        await tab.attachScreencast(params.viewerId, {
          viewport: params.viewport,
          onFrame: (frame): void => {
            deliverFrameToViewer(tracked, viewer, frame);
          },
        });
      } catch (error: unknown) {
        if (tracked.viewers.get(params.viewerId) === viewer) {
          tracked.viewers.delete(params.viewerId);
        }
        throw wrapRunnerError(error);
      }

      // If viewer was detached (e.g. client disconnected) while attachScreencast was in flight,
      // stop screencast only when no newer attach replaced this viewerId.
      if (tracked.viewers.get(params.viewerId) !== viewer) {
        if (!tracked.viewers.has(params.viewerId)) {
          try {
            await tab.detachScreencast(params.viewerId);
          } catch {
            // Ignore detach race
          }
        }
        throw new BrowserNodeRunnerError(
          "browser_unavailable",
          `Viewer "${params.viewerId}" detached while attaching screencast.`,
        );
      }

      const state = toBrowserTabState(tab.info(), tab.currentViewport(), now());
      return {
        state,
        lastSeq: viewer.lastSentSeq,
        maxFrameBytes,
        ackWindow: BROWSER_STREAM_ACK_WINDOW,
      };
    },

    async streamDetach(
      params: BrowserNodeStreamDetachParams,
    ): Promise<BrowserNodeStreamDetachReply> {
      const tracked = requireTab(params.browserId);
      const existed = tracked.viewers.delete(params.viewerId);
      if (!existed) {
        return { detached: false };
      }
      try {
        await tracked.engineEntry.engine
          .getTab(tracked.browserId)
          .detachScreencast(params.viewerId);
      } catch {
        // Tab may have closed concurrently
      }
      return { detached: true };
    },

    streamAck(
      params: BrowserNodeStreamAckParams & {
        readonly ownerId?: string | number;
      },
    ): BrowserNodeStreamAckReply {
      const tracked = requireTab(params.browserId);
      const viewer = tracked.viewers.get(params.viewerId);
      if (viewer === undefined) {
        return { ok: false };
      }
      if (
        params.ownerId !== undefined &&
        viewer.ownerId !== undefined &&
        viewer.ownerId !== params.ownerId
      ) {
        return { ok: false };
      }
      if (viewer.awaitingAckSeq === params.seq) {
        viewer.awaitingAckSeq = null;
      }
      try {
        tracked.engineEntry.engine
          .getTab(tracked.browserId)
          .ackScreencastFrame(params.viewerId, params.seq);
      } catch {
        return { ok: false };
      }
      return { ok: true };
    },

    flushDeferredFrames(ownerId?: string | number): void {
      for (const tracked of tabs.values()) {
        for (const viewer of tracked.viewers.values()) {
          if (ownerId !== undefined && viewer.ownerId !== ownerId) {
            continue;
          }
          const deferred = viewer.deferredFrame;
          if (deferred !== null) {
            deliverFrameToViewer(tracked, viewer, deferred);
          }
        }
      }
    },

    async detachOwner(ownerId: string | number): Promise<void> {
      const detachTasks: Promise<void>[] = [];
      for (const tracked of tabs.values()) {
        const viewersSnapshot = [...tracked.viewers.values()];
        for (const viewer of viewersSnapshot) {
          if (viewer.ownerId !== ownerId) {
            continue;
          }
          tracked.viewers.delete(viewer.viewerId);
          detachTasks.push(
            (async (): Promise<void> => {
              try {
                await tracked.engineEntry.engine
                  .getTab(tracked.browserId)
                  .detachScreencast(viewer.viewerId);
              } catch {
                // Ignore disconnect races
              }
            })(),
          );
        }
      }
      await Promise.allSettled(detachTasks);
    },
  };
}
