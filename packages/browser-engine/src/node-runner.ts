/**
 * Single shared `BrowserNodeRunner` orchestrating pooled `@yuki/browser-engine` instances
 * for Host local nodes, SSH Remote Daemons, and Desktop Companion reverse nodes.
 *
 * Unifies:
 * - Serialized `open()` with `launchingCount` protection (prevents cold-start tick eviction,
 *   double-eviction races, and `tabOpened` popup misattribution)
 * - Persistent named profile pooling (`managed:<profileName>`) alongside incognito & loopback attach
 * - Single authoritative `BrowserEngineErrorCode -> BrowserErrorCode` mapping
 * - Pluggable frame backpressure (`canDeliverFrame` / `flushDeferredFrames` / `detachOwner`)
 * - 0-viewer `setViewport`, `windowsVirtualKeyCode` keyboard forwarding, `back`/`forward` mouse buttons,
 *   merged `type(submit: true)` effects, and real ring-buffer `droppedCount`
 */

import {
  BROWSER_DEFAULT_PROFILE,
  BROWSER_DEFAULT_VIEWPORT,
  fitsBrowserViewport,
  isAllowedBrowserUrl,
  isValidLoopbackPort,
  resolveBrowserProfile,
  type BrowserBackendMode,
  type BrowserCommandResult,
  type BrowserNodeCloseParams,
  type BrowserNodeCloseReply,
  type BrowserNodeCommandParams,
  type BrowserNodeOpenParams,
  type BrowserNodeOpenReply,
} from "@yuki/client-contracts/browser";
import { isBrowserEngineError } from "./errors";
import type { BrowserTab } from "./tab";
import type { BrowserContextSpec } from "./types";

import {
  BrowserNodeRunnerError,
  wrapRunnerError,
  parseEnvAttachPort,
  toBrowserTabState,
  type EngineEntry,
  type TrackedTab,
  type BrowserNodeRunnerOptions,
  type BrowserNodeRunner,
} from "./node-contract";
import { createNodePool, NodeActivity, closeTabQuietly } from "./node-pool";
import { bindLifecycle } from "./node-lifetime";
import { bindProbe } from "./node-probe";
import { bindStreams } from "./node-streams";
import { executeBrowserCommand } from "./node-commands";
export {
  BrowserNodeRunnerError,
  isBrowserNodeRunnerError,
  mapEngineErrorCode,
  toBrowserProtocolError,
  type BrowserNodeRunnerFrameEvent,
  type BrowserNodeRunnerPopupEvent,
  type BrowserNodeRunnerSelectPopupEvent,
  type BrowserNodeRunnerDownloadEvent,
  type BrowserNodeRunnerStatus,
  type BrowserNodeRunnerOptions,
  type BrowserNodeRunner,
} from "./node-contract";
export function createBrowserNodeRunner(
  options: BrowserNodeRunnerOptions,
): BrowserNodeRunner {
  const pool = createNodePool(options);
  const activity = new NodeActivity();
  const {
    env,
    now,
    pooling,
    tabs,
    requireTab,
    getOrCreateEngine,
    enforceGlobalLimits,
  } = pool;
  const allowUpload = options.allowUpload !== false;
  let openTail: Promise<void> = Promise.resolve();
  const isDisposed = (): boolean => activity.disposed;

  return {
    ...bindProbe(pool),
    ...bindLifecycle(pool, activity),
    ...bindStreams(pool, activity),
    async open(
      params: BrowserNodeOpenParams & { readonly workspaceRoot?: string },
    ): Promise<BrowserNodeOpenReply> {
      if (isDisposed()) {
        throw new BrowserNodeRunnerError(
          "browser_unavailable",
          "BrowserNodeRunner has been disposed.",
        );
      }
      if (params.url !== undefined && !isAllowedBrowserUrl(params.url)) {
        throw new BrowserNodeRunnerError(
          "browser_policy_denied",
          `Disallowed navigation URL: ${params.url}`,
        );
      }
      const profile = resolveBrowserProfile(params.profile);
      if (profile === null) {
        throw new BrowserNodeRunnerError(
          "bad_request",
          "Invalid browser profile specification.",
        );
      }
      const viewport = params.viewport ?? BROWSER_DEFAULT_VIEWPORT;
      if (!fitsBrowserViewport(viewport)) {
        throw new BrowserNodeRunnerError(
          "bad_request",
          "Viewport dimensions or dpr exceed allowed bounds.",
        );
      }
      const mode: BrowserBackendMode = params.mode ?? "managed";
      let attachPort: number | undefined = undefined;
      if (mode === "attach") {
        attachPort =
          params.attachPort ??
          parseEnvAttachPort(env) ??
          options.defaultAttachPort;
        if (attachPort === undefined || !isValidLoopbackPort(attachPort)) {
          throw new BrowserNodeRunnerError(
            "bad_request",
            "Attach mode requires a valid loopback attachPort (1-65535).",
          );
        }
      }

      // Serialize open() so concurrent opens never bypass limits, double-evict victims,
      // or race with tick() during cold start.
      const prevOpen = openTail;
      const { promise: nextOpen, resolve: releaseOpen } =
        Promise.withResolvers<void>();
      openTail = nextOpen;

      activity.inFlightCommands += 1;
      activity.unattendedSince = null;
      let entry: EngineEntry | null = null;
      try {
        await prevOpen;
        if (isDisposed()) {
          throw new BrowserNodeRunnerError(
            "browser_unavailable",
            "BrowserNodeRunner has been disposed.",
          );
        }

        await enforceGlobalLimits(params.scope);

        const targetProfileName =
          profile.kind === "named" ? profile.name : BROWSER_DEFAULT_PROFILE;
        entry = getOrCreateEngine(mode, targetProfileName, attachPort);
        entry.launchingCount += 1;

        let context: BrowserContextSpec = "default";
        if (profile.kind === "incognito") {
          context = "incognito";
        } else if (
          pooling === "isolated-context" &&
          profile.name !== BROWSER_DEFAULT_PROFILE
        ) {
          context = { isolated: profile.name };
        }

        const workspaceRoot =
          allowUpload &&
          params.workspaceRoot !== undefined &&
          params.workspaceRoot.trim().length > 0
            ? params.workspaceRoot
            : undefined;

        const tabInfo = await entry.engine.openTab({
          scope: params.scope,
          context,
          viewport,
          ...(params.url !== undefined ? { url: params.url } : {}),
          ...(workspaceRoot !== undefined
            ? { allowedUploadRoots: [workspaceRoot] }
            : {}),
        });

        if (isDisposed()) {
          await closeTabQuietly(entry.engine, tabInfo.tabId);
          throw new BrowserNodeRunnerError(
            "browser_unavailable",
            "BrowserNodeRunner has been disposed.",
          );
        }
        let openedTab: BrowserTab | null = null;
        try {
          openedTab = entry.engine.getTab(tabInfo.tabId);
        } catch {
          throw new BrowserNodeRunnerError(
            "browser_unavailable",
            `Browser tab "${tabInfo.tabId}" closed before open completed.`,
          );
        }

        const startedAt = now();
        entry.lastActiveAt = startedAt;
        const tracked: TrackedTab = {
          browserId: tabInfo.tabId,
          scope: params.scope,
          engineEntry: entry,
          mode,
          profile,
          workspaceRoot,
          startedAt,
          viewers: new Map(),
          pendingCloseReason: null,
        };
        tabs.set(tracked.browserId, tracked);

        const state = toBrowserTabState(
          tabInfo,
          openedTab.currentViewport(),
          startedAt,
        );
        return {
          browserId: tracked.browserId,
          mode,
          profile,
          state,
          startedAt,
        };
      } catch (error: unknown) {
        throw wrapRunnerError(error);
      } finally {
        if (entry !== null) {
          entry.launchingCount = Math.max(0, entry.launchingCount - 1);
          entry.lastActiveAt = now();
        }
        activity.inFlightCommands = Math.max(0, activity.inFlightCommands - 1);
        releaseOpen();
      }
    },

    async close(
      params: BrowserNodeCloseParams,
    ): Promise<BrowserNodeCloseReply> {
      const tracked = requireTab(params.browserId);
      activity.inFlightCommands += 1;
      tracked.pendingCloseReason = params.reason ?? "user_closed";
      try {
        await tracked.engineEntry.engine.closeTab(tracked.browserId);
        return { closed: true };
      } catch (error: unknown) {
        if (isBrowserEngineError(error, "TAB_NOT_FOUND")) {
          tabs.delete(tracked.browserId);
          return { closed: false };
        }
        throw wrapRunnerError(error);
      } finally {
        activity.inFlightCommands = Math.max(0, activity.inFlightCommands - 1);
      }
    },

    async command(
      params: BrowserNodeCommandParams & { readonly workspaceRoot?: string },
    ): Promise<BrowserCommandResult> {
      const tracked = requireTab(params.browserId);
      const tab = tracked.engineEntry.engine.getTab(tracked.browserId);
      const actor = params.actor;
      const cmd = params.command;

      activity.inFlightCommands += 1;
      activity.unattendedSince = null;
      tracked.engineEntry.lastActiveAt = now();
      try {
        return await executeBrowserCommand(
          {
            tab,
            tracked,
            now,
            actor,
            allowUpload,
            workspaceRoot: params.workspaceRoot,
          },
          cmd,
        );
      } catch (error: unknown) {
        throw wrapRunnerError(error);
      } finally {
        activity.inFlightCommands = Math.max(0, activity.inFlightCommands - 1);
      }
    },
  };
}
