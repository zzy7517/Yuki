/*
 * Remote daemon embedded browser manager (`apps/remote/src/daemon/browsers.ts`).
 *
 * Thin RPC + backpressure bridge over the shared `@yuki/browser-engine` `BrowserNodeRunner`
 * and `@yuki/client-contracts` `browser-parse.ts` validators.
 */
import { isAbsolute } from "node:path";
import {
  createBrowserNodeRunner,
  toBrowserProtocolError,
  type BrowserDoctorReport,
  type BrowserEngine,
  type BrowserEngineOptions,
  type ProbeEnvironmentOptions,
} from "@yuki/browser-engine";
import {
  parseBrowserNodeCloseParams,
  parseBrowserNodeCommandParams,
  parseBrowserNodeOpenParams,
  parseBrowserNodeProbeParams,
  parseBrowserNodeStreamAckParams,
  parseBrowserNodeStreamAttachParams,
  parseBrowserNodeStreamDetachParams,
  type BrowserCloseReason,
  type BrowserCommandResult,
  type BrowserErrorCode,
  type BrowserNodeCloseReply,
  type BrowserNodeOpenReply,
  type BrowserNodeProbeReply,
  type BrowserNodeStreamAckReply,
  type BrowserNodeStreamAttachReply,
  type BrowserNodeStreamDetachReply,
  type BrowserParseResult,
} from "@yuki/client-contracts";
import {
  ErrorCode,
  type RemoteBrowserClosedNotification,
  type RemoteBrowserDownloadNotification,
  type RemoteBrowserFrameNotification,
  type RemoteBrowserOpenedNotification,
  type RemoteBrowserSelectPopupNotification,
  type RemoteBrowserStateNotification,
} from "@yuki/remote-protocol";
import { badRequest, Refused } from "./errors";

export interface RemoteBrowsersOptions {
  readonly root: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly platform?: "linux" | "darwin" | "win32";
  readonly maxTabsPerScope?: number;
  readonly maxTotalTabs?: number;
  readonly browserIdleTimeoutMs?: number;
  readonly tabIdleTimeoutMs?: number;
  readonly unattendedMs?: number;
  readonly now?: () => number;
  readonly log: (
    scope: string,
    message: string,
    extra?: Readonly<Record<string, unknown>>,
  ) => void;
  /** Returns false when the client's socket is currently backpressured. */
  readonly isClientWritable: (clientId: number) => boolean;
  readonly onFrame: (
    clientId: number,
    params: RemoteBrowserFrameNotification,
  ) => void;
  readonly onState: (params: RemoteBrowserStateNotification) => void;
  readonly onSelectPopup?: (
    params: RemoteBrowserSelectPopupNotification,
  ) => void;
  readonly onDownload?: (params: RemoteBrowserDownloadNotification) => void;
  readonly onClosed: (params: RemoteBrowserClosedNotification) => void;
  readonly onOpened?: (params: RemoteBrowserOpenedNotification) => void;
  /** Dependency injection hooks for deterministic unit tests. */
  readonly createEngine?: (options: BrowserEngineOptions) => BrowserEngine;
  readonly probeEnvironment?: (
    options?: ProbeEnvironmentOptions,
  ) => Promise<BrowserDoctorReport>;
  readonly probeAttach?: (
    port: number,
    timeoutMs: number,
  ) => Promise<{ readonly wsUrl: string; readonly browserVersion?: string }>;
}

export interface RemoteBrowsersStatus {
  readonly activeTabs: number;
  readonly engines: number;
  readonly viewers: number;
  readonly inFlightCommands: number;
}

export interface RemoteBrowsers {
  probe(params: Record<string, unknown>): Promise<BrowserNodeProbeReply>;
  open(params: Record<string, unknown>): Promise<BrowserNodeOpenReply>;
  close(params: Record<string, unknown>): Promise<BrowserNodeCloseReply>;
  command(params: Record<string, unknown>): Promise<BrowserCommandResult>;
  streamAttach(
    clientId: number,
    params: Record<string, unknown>,
  ): Promise<BrowserNodeStreamAttachReply>;
  streamDetach(
    clientId: number,
    params: Record<string, unknown>,
  ): Promise<BrowserNodeStreamDetachReply>;
  streamAck(
    clientId: number,
    params: Record<string, unknown>,
  ): BrowserNodeStreamAckReply;
  onClientWritable(clientId: number): void;
  detachClient(clientId: number): Promise<void>;
  tick(nowMs: number, attended: boolean): Promise<void>;
  hasLiveTabs(): boolean;
  hasInFlightCommands(): boolean;
  status(): RemoteBrowsersStatus;
  closeAll(reason?: BrowserCloseReason): Promise<void>;
}

function unwrapParsed<T>(parsed: BrowserParseResult<T>): T {
  if (!parsed.ok) {
    throw badRequest(parsed.error);
  }
  return parsed.value;
}

function mapErrorCodeToRpc(code: BrowserErrorCode): number {
  switch (code) {
    case "unknown_browser":
      return ErrorCode.unknown_browser;
    case "browser_unavailable":
      return ErrorCode.browser_unavailable;
    case "browser_policy_denied":
      return ErrorCode.browser_policy_denied;
    case "browser_control_conflict":
      return ErrorCode.browser_control_conflict;
    case "browser_limit_reached":
      return ErrorCode.browser_limit_reached;
    case "browser_timeout":
      return ErrorCode.browser_timeout;
    case "bad_request":
      return ErrorCode.bad_request;
    case "runtime_error":
      return ErrorCode.runtime_error;
    default: {
      const unreachable: never = code;
      return unreachable;
    }
  }
}

function mapRunnerError(error: unknown): Refused {
  if (error instanceof Refused) {
    return error;
  }
  const proto = toBrowserProtocolError(error);
  return new Refused(
    mapErrorCodeToRpc(proto.code),
    proto.message,
    proto.details,
  );
}

function parseOptionalWorkspaceRoot(
  rawParams: Readonly<Record<string, unknown>>,
): string | undefined {
  const raw = rawParams.workspaceRoot;
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string" || raw.trim().length === 0 || !isAbsolute(raw)) {
    throw badRequest("workspaceRoot must be a non-empty absolute path");
  }
  return raw;
}

export function createRemoteBrowsers(
  options: RemoteBrowsersOptions,
): RemoteBrowsers {
  const runner = createBrowserNodeRunner({
    dataDir: options.root,
    env: options.env,
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.maxTabsPerScope !== undefined
      ? { maxTabsPerScope: options.maxTabsPerScope }
      : {}),
    ...(options.maxTotalTabs !== undefined
      ? { maxTotalTabs: options.maxTotalTabs }
      : {}),
    ...(options.browserIdleTimeoutMs !== undefined
      ? { browserIdleTimeoutMs: options.browserIdleTimeoutMs }
      : {}),
    ...(options.tabIdleTimeoutMs !== undefined
      ? { tabIdleTimeoutMs: options.tabIdleTimeoutMs }
      : {}),
    ...(options.unattendedMs !== undefined
      ? { unattendedMs: options.unattendedMs }
      : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    log: options.log,
    canDeliverFrame: ({ ownerId }): boolean =>
      typeof ownerId === "number" ? options.isClientWritable(ownerId) : true,
    onFrame: (frame): void => {
      if (typeof frame.ownerId !== "number") {
        return;
      }
      options.onFrame(frame.ownerId, {
        browserId: frame.browserId,
        viewerId: frame.viewerId,
        seq: frame.seq,
        jpegBase64: frame.jpegBase64,
        width: frame.width,
        height: frame.height,
        ...(frame.cursor !== undefined ? { cursor: frame.cursor } : {}),
        timestamp: frame.timestamp,
      });
    },
    onState: (state): void => {
      options.onState(state);
    },
    onSelectPopup: (popup): void => {
      options.onSelectPopup?.(popup);
    },
    onDownload: (download): void => {
      options.onDownload?.(download);
    },
    onClosed: (closed): void => {
      options.onClosed(closed);
    },
    onPopupOpened: (opened): void => {
      options.onOpened?.(opened);
    },
    ...(options.createEngine !== undefined
      ? { createEngine: options.createEngine }
      : {}),
    ...(options.probeEnvironment !== undefined
      ? { probeEnvironment: options.probeEnvironment }
      : {}),
    ...(options.probeAttach !== undefined
      ? { probeAttach: options.probeAttach }
      : {}),
  });

  return {
    async probe(rawParams): Promise<BrowserNodeProbeReply> {
      const params = unwrapParsed(parseBrowserNodeProbeParams(rawParams));
      try {
        return await runner.probe(params);
      } catch (error: unknown) {
        throw mapRunnerError(error);
      }
    },

    async open(rawParams): Promise<BrowserNodeOpenReply> {
      const params = unwrapParsed(parseBrowserNodeOpenParams(rawParams));
      const workspaceRoot = parseOptionalWorkspaceRoot(rawParams);
      try {
        return await runner.open({
          ...params,
          ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        });
      } catch (error: unknown) {
        throw mapRunnerError(error);
      }
    },

    async close(rawParams): Promise<BrowserNodeCloseReply> {
      const params = unwrapParsed(parseBrowserNodeCloseParams(rawParams));
      try {
        return await runner.close(params);
      } catch (error: unknown) {
        throw mapRunnerError(error);
      }
    },

    async command(rawParams): Promise<BrowserCommandResult> {
      const params = unwrapParsed(parseBrowserNodeCommandParams(rawParams));
      try {
        return await runner.command(params);
      } catch (error: unknown) {
        throw mapRunnerError(error);
      }
    },

    async streamAttach(
      clientId,
      rawParams,
    ): Promise<BrowserNodeStreamAttachReply> {
      const params = unwrapParsed(
        parseBrowserNodeStreamAttachParams(rawParams),
      );
      try {
        return await runner.streamAttach({ ...params, ownerId: clientId });
      } catch (error: unknown) {
        throw mapRunnerError(error);
      }
    },

    async streamDetach(
      _clientId,
      rawParams,
    ): Promise<BrowserNodeStreamDetachReply> {
      const params = unwrapParsed(
        parseBrowserNodeStreamDetachParams(rawParams),
      );
      try {
        return await runner.streamDetach(params);
      } catch (error: unknown) {
        throw mapRunnerError(error);
      }
    },

    streamAck(clientId, rawParams): BrowserNodeStreamAckReply {
      const params = unwrapParsed(parseBrowserNodeStreamAckParams(rawParams));
      try {
        return runner.streamAck({ ...params, ownerId: clientId });
      } catch (error: unknown) {
        throw mapRunnerError(error);
      }
    },

    onClientWritable(clientId): void {
      runner.flushDeferredFrames(clientId);
    },

    async detachClient(clientId): Promise<void> {
      await runner.detachOwner(clientId);
    },

    async tick(nowMs, attended): Promise<void> {
      await runner.tick(nowMs, attended);
    },

    hasLiveTabs(): boolean {
      return runner.hasLiveTabs();
    },

    hasInFlightCommands(): boolean {
      return runner.hasInFlightCommands();
    },

    status(): RemoteBrowsersStatus {
      return runner.status();
    },

    async closeAll(reason?: BrowserCloseReason): Promise<void> {
      await runner.closeAll(reason);
    },
  };
}
