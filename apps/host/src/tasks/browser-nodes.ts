/**
 * Browser execution node adapters (`host`, `ssh`, `client`) used by `BrowserNodeRegistry` and
 * `TaskBrowsers`.
 *
 * - `host`: thin wrapper over `@yuki/browser-engine`'s shared `BrowserNodeRunner`.
 * - `ssh`: thin JSON-RPC + notification adapter validating inbound daemon notifications via
 *   `@yuki/client-contracts`'s `browser-parse.ts` and auto-acking dropped frames.
 * - `client`: `/ws` reverse-registered desktop companion node with strict owner-socket routing.
 */
import {
  createBrowserNodeRunner,
  toBrowserProtocolError,
  type BrowserEngine,
  type BrowserEngineOptions,
  type EngineEvent,
  type ManagedLaunchOptions,
} from "@yuki/browser-engine";
import {
  BROWSER_HOST_COMMAND_EVENT_NAME,
  BROWSER_MAX_FRAME_BYTES,
  browserHostCommandTarget,
  parseDaemonBrowserNotification,
  parseDaemonBrowserOpenedNotification,
  type BrowserBackendMode,
  type BrowserCommandResult,
  type BrowserControlSnapshot,
  type BrowserControlState,
  type BrowserHostArgs,
  type BrowserHostCommand,
  type BrowserHostCommandEvent,
  type BrowserHostCommandResult,
  type BrowserNodeCapabilities,
  type BrowserNodeCloseParams,
  type BrowserNodeCloseReply,
  type BrowserNodeCommandParams,
  type BrowserNodeKind,
  type BrowserNodeOpenParams,
  type BrowserNodeOpenReply,
  type BrowserNodeProbeParams,
  type BrowserNodeProbeReply,
  type BrowserNodeStatus,
  type BrowserNodeStreamAckParams,
  type BrowserNodeStreamAckReply,
  type BrowserNodeStreamAttachParams,
  type BrowserNodeStreamAttachReply,
  type BrowserNodeStreamDetachParams,
  type BrowserNodeStreamDetachReply,
  type BrowserNodeView,
  type BrowserProtocolError,
  type WorkspaceBrowserClosedEvent,
  type WorkspaceBrowserDialogEvent,
  type WorkspaceBrowserDownloadEvent,
  type WorkspaceBrowserFrameEvent,
  type WorkspaceBrowserSelectPopupEvent,
  type WorkspaceBrowserStateEvent,
} from "@yuki/client-contracts";
import type {
  BrowserMethodName,
  ExtendedDaemonNotificationName,
  ParamsOf,
  ReplyOf,
} from "@yuki/remote/protocol";
import { randomUUID } from "node:crypto";
import process from "node:process";
import type { Wire } from "../pipe/wire-service";
import { Refusal } from "../wire";

export const DEFAULT_MAX_TABS_PER_SCOPE = 5;
export const DEFAULT_MAX_TOTAL_TABS = 16;
export const DEFAULT_TAB_IDLE_TIMEOUT_MS = 45 * 60_000;
export const DEFAULT_BROWSER_IDLE_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_TAB_SWEEP_INTERVAL_MS = 60_000;
export const DEFAULT_ATTACH_PORT = 9222;
export const DEFAULT_CLIENT_COMMAND_TIMEOUT_MS = 30_000;

export interface BrowserNodeEventSink {
  onFrame(nodeId: string, event: WorkspaceBrowserFrameEvent): void;
  onState(nodeId: string, event: WorkspaceBrowserStateEvent): void;
  onDialog(nodeId: string, event: WorkspaceBrowserDialogEvent): void;
  onSelectPopup(nodeId: string, event: WorkspaceBrowserSelectPopupEvent): void;
  onDownload(nodeId: string, event: WorkspaceBrowserDownloadEvent): void;
  onClosed(nodeId: string, event: WorkspaceBrowserClosedEvent): void;
  onPopupOpened(
    nodeId: string,
    opened: BrowserNodeOpenReply & { readonly scope: string },
  ): void;
}

export interface BrowserNodeOpenInput extends BrowserNodeOpenParams {
  /** Host-resolved workspace root for upload `realpath` containment (never from wire). */
  readonly workspaceRoot?: string;
}

export interface BrowserNodeAdapter {
  readonly nodeId: string;
  readonly kind: BrowserNodeKind;
  readonly label: string;
  /** Optional host/SSH aliases (e.g. `MacBook-Pro-96`) accepted by explicit node selectors. */
  readonly aliases?: readonly string[];
  readonly machineId?: string;
  readonly platform: string;
  readonly arch: string;
  readonly ownerSocketId?: number | undefined;
  status(): BrowserNodeStatus;
  capabilities(): BrowserNodeCapabilities;
  view(isWorkspaceDefault: boolean): BrowserNodeView;
  probe(params?: BrowserNodeProbeParams): Promise<BrowserNodeProbeReply>;
  open(params: BrowserNodeOpenInput): Promise<BrowserNodeOpenReply>;
  close(params: BrowserNodeCloseParams): Promise<BrowserNodeCloseReply>;
  command(
    params: BrowserNodeCommandParams & { readonly workspaceRoot?: string },
  ): Promise<BrowserCommandResult>;
  streamAttach(
    params: BrowserNodeStreamAttachParams,
  ): Promise<BrowserNodeStreamAttachReply>;
  streamDetach(
    params: BrowserNodeStreamDetachParams,
  ): Promise<BrowserNodeStreamDetachReply>;
  streamAck(
    params: BrowserNodeStreamAckParams,
  ): Promise<BrowserNodeStreamAckReply>;
  sweepIdleTabs?(): Promise<readonly string[]>;
  dispose?(): Promise<void> | void;
}

export interface ClientBrowserNodeHandle extends BrowserNodeAdapter {
  hasTab(browserId: string): boolean;
  noteTabClosed(browserId: string): void;
  resolveReply(
    commandId: string,
    reply:
      | { readonly ok: true; readonly result: BrowserHostCommandResult }
      | { readonly ok: false; readonly error: BrowserProtocolError },
  ): boolean;
}

/**
 * Clean transport interface for SSH browser nodes (`apps/host/src/ssh/browsers.ts`) to plug
 * online SSH machines directly into `BrowserNodeRegistry.registerSshNode(...)`.
 */
export interface SshBrowserRpcClient {
  readonly machineId: string;
  readonly label: string;
  readonly aliases?: readonly string[];
  readonly platform: string;
  readonly arch: string;
  isOnline(): boolean;
  request<M extends BrowserMethodName>(
    method: M,
    params: ParamsOf<M>,
    timeoutMs?: number,
  ): Promise<ReplyOf<M>>;
  onNotification(
    handler: (
      method: ExtendedDaemonNotificationName,
      params: Record<string, unknown>,
    ) => void,
  ): () => void;
}

export interface LocalHostEngineFactoryInput {
  readonly mode: BrowserBackendMode;
  readonly attachPort?: number;
  readonly onEvent: (event: EngineEvent) => void;
}

export function controlSnapshotOf(
  control: BrowserControlState,
  activeAgentLabel?: string,
): BrowserControlSnapshot {
  if (control === "secretTaint") {
    return { control: "secretTaint", secretTaint: true };
  }
  if (control === "agent") {
    return {
      control: "agent",
      secretTaint: false,
      ...(activeAgentLabel !== undefined && activeAgentLabel !== ""
        ? { activeAgentLabel }
        : {}),
    };
  }
  return { control, secretTaint: false };
}

export function toBrowserRefusal(error: unknown): Refusal {
  if (error instanceof Refusal) {
    return error;
  }
  const proto = toBrowserProtocolError(error);
  return new Refusal(proto.code, proto.message);
}

function protocolErrorToRefusal(error: BrowserProtocolError): Refusal {
  return new Refusal(error.code, error.message);
}

/* ------------------------------------------------------ Local host node */

export interface LocalHostBrowserNodeOptions {
  readonly machineId: string;
  readonly label: string;
  readonly dataDir: string;
  readonly now: () => number;
  readonly sink: BrowserNodeEventSink;
  readonly maxTabsPerScope: number;
  readonly maxTotalTabs: number;
  readonly tabIdleTimeoutMs: number;
  readonly browserIdleTimeoutMs: number;
  readonly tabSweepIntervalMs: number;
  readonly managedLaunch?: ManagedLaunchOptions | undefined;
  readonly platform?: BrowserEngineOptions["platform"] | undefined;
  readonly arch?: string | undefined;
  readonly createLocalEngine?:
    | ((input: LocalHostEngineFactoryInput) => BrowserEngine)
    | undefined;
}

export function createLocalBrowserNode(
  options: LocalHostBrowserNodeOptions,
): BrowserNodeAdapter {
  const nodeId = `host:${options.machineId}`;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  let lastProbe: BrowserNodeProbeReply | null = null;
  let disposed = false;

  const createLocalEngine = options.createLocalEngine;
  const runner = createBrowserNodeRunner({
    dataDir: options.dataDir,
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.managedLaunch !== undefined
      ? { managedLaunch: options.managedLaunch }
      : {}),
    defaultAttachPort: DEFAULT_ATTACH_PORT,
    maxTabsPerScope: options.maxTabsPerScope,
    maxTotalTabs: options.maxTotalTabs,
    browserIdleTimeoutMs: options.browserIdleTimeoutMs,
    tabIdleTimeoutMs: options.tabIdleTimeoutMs,
    tabSweepIntervalMs: options.tabSweepIntervalMs,
    now: options.now,
    onFrame: (frame): void => {
      options.sink.onFrame(nodeId, {
        kind: "frame",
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
    onState: (event): void => {
      options.sink.onState(nodeId, { kind: "state", state: event.state });
    },
    onSelectPopup: (event): void => {
      options.sink.onSelectPopup(nodeId, {
        kind: "selectPopup",
        browserId: event.browserId,
        popupId: event.popupId,
        bounds: event.bounds,
        multiple: event.multiple,
        options: event.options,
      });
    },
    onDownload: (event): void => {
      options.sink.onDownload(nodeId, {
        kind: "download",
        browserId: event.browserId,
        downloadId: event.downloadId,
        filename: event.filename,
        ...(event.url !== undefined ? { url: event.url } : {}),
        state: event.state,
        receivedBytes: event.receivedBytes,
        totalBytes: event.totalBytes,
      });
    },
    onClosed: (event): void => {
      options.sink.onClosed(nodeId, {
        kind: "closed",
        browserId: event.browserId,
        reason: event.reason,
        ...(event.message !== undefined ? { message: event.message } : {}),
      });
    },
    onPopupOpened: (opened): void => {
      options.sink.onPopupOpened(nodeId, opened);
    },
    ...(createLocalEngine !== undefined
      ? {
          createEngine: (engineOptions: BrowserEngineOptions): BrowserEngine =>
            createLocalEngine({
              mode: engineOptions.mode ?? "managed",
              ...(engineOptions.mode === "attach" &&
              typeof engineOptions.attach?.target === "number"
                ? { attachPort: engineOptions.attach.target }
                : {}),
              onEvent: (event: EngineEvent): void => {
                engineOptions.onEvent?.(event);
              },
            }),
        }
      : {}),
  });

  const capabilities = (): BrowserNodeCapabilities =>
    lastProbe?.capabilities ?? {
      managed: true,
      attach: true,
      headless: options.managedLaunch?.headless ?? true,
      persistentProfiles: true,
      maxTabs: options.maxTotalTabs,
      maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
    };

  const status = (): BrowserNodeStatus => {
    if (disposed) {
      return "offline";
    }
    if (lastProbe !== null && !lastProbe.available) {
      return "unavailable";
    }
    return "ready";
  };

  return {
    nodeId,
    kind: "host",
    label: options.label,
    machineId: options.machineId,
    platform,
    arch,
    status,
    capabilities,
    view(isWorkspaceDefault: boolean): BrowserNodeView {
      const probed = lastProbe;
      return {
        nodeId,
        kind: "host",
        label: options.label,
        machineId: options.machineId,
        platform,
        arch,
        status: status(),
        isWorkspaceDefault,
        defaultMode: probed?.defaultMode ?? "managed",
        supportedModes: probed?.supportedModes ?? ["managed", "attach"],
        ...(probed?.browserVersion !== undefined
          ? { browserVersion: probed.browserVersion }
          : {}),
        activeTabs: runner.status().activeTabs,
        capabilities: capabilities(),
        ...(probed !== null && probed.diagnostics.length > 0
          ? { diagnostics: probed.diagnostics }
          : {}),
      };
    },
    async probe(
      params?: BrowserNodeProbeParams,
    ): Promise<BrowserNodeProbeReply> {
      try {
        const reply = await runner.probe(params);
        lastProbe = reply;
        return reply;
      } catch (error: unknown) {
        throw toBrowserRefusal(error);
      }
    },
    async open(params: BrowserNodeOpenInput): Promise<BrowserNodeOpenReply> {
      try {
        return await runner.open(params);
      } catch (error: unknown) {
        throw toBrowserRefusal(error);
      }
    },
    async close(
      params: BrowserNodeCloseParams,
    ): Promise<BrowserNodeCloseReply> {
      try {
        return await runner.close(params);
      } catch (error: unknown) {
        throw toBrowserRefusal(error);
      }
    },
    async command(
      params: BrowserNodeCommandParams & { readonly workspaceRoot?: string },
    ): Promise<BrowserCommandResult> {
      try {
        return await runner.command(params);
      } catch (error: unknown) {
        throw toBrowserRefusal(error);
      }
    },
    async streamAttach(
      params: BrowserNodeStreamAttachParams,
    ): Promise<BrowserNodeStreamAttachReply> {
      try {
        return await runner.streamAttach(params);
      } catch (error: unknown) {
        throw toBrowserRefusal(error);
      }
    },
    async streamDetach(
      params: BrowserNodeStreamDetachParams,
    ): Promise<BrowserNodeStreamDetachReply> {
      try {
        return await runner.streamDetach(params);
      } catch (error: unknown) {
        throw toBrowserRefusal(error);
      }
    },
    async streamAck(
      params: BrowserNodeStreamAckParams,
    ): Promise<BrowserNodeStreamAckReply> {
      try {
        return await Promise.resolve(runner.streamAck(params));
      } catch (error: unknown) {
        throw toBrowserRefusal(error);
      }
    },
    async sweepIdleTabs(): Promise<readonly string[]> {
      const ids = await runner.sweepIdleTabs();
      return ids;
    },
    async dispose(): Promise<void> {
      disposed = true;
      await runner.dispose();
    },
  };
}

/* --------------------------------------------------------- SSH remote node */

export function createSshBrowserNode(
  client: SshBrowserRpcClient,
  sink: BrowserNodeEventSink,
): BrowserNodeAdapter {
  const nodeId = `ssh:${client.machineId}`;
  const tabs = new Set<string>();
  let lastProbe: BrowserNodeProbeReply | null = null;

  const capabilities = (): BrowserNodeCapabilities =>
    lastProbe?.capabilities ?? {
      managed: true,
      attach: true,
      headless: true,
      persistentProfiles: true,
      maxTabs: DEFAULT_MAX_TOTAL_TABS,
      maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
    };

  const status = (): BrowserNodeStatus => {
    if (!client.isOnline()) {
      return "offline";
    }
    if (lastProbe !== null && !lastProbe.available) {
      return "unavailable";
    }
    return "ready";
  };

  const requireOnline = (): void => {
    if (!client.isOnline()) {
      throw new Refusal(
        "browser_unavailable",
        `SSH browser node "${client.label}" is offline`,
      );
    }
  };

  const ackDroppedFrame = (params: Readonly<Record<string, unknown>>): void => {
    const browserId = params.browserId;
    const viewerId = params.viewerId;
    const seq = params.seq;
    if (
      typeof browserId === "string" &&
      browserId.length > 0 &&
      typeof viewerId === "string" &&
      viewerId.length > 0 &&
      typeof seq === "number" &&
      Number.isSafeInteger(seq) &&
      seq >= 0 &&
      client.isOnline()
    ) {
      const sendAck = async (): Promise<void> => {
        try {
          await client.request(
            "browser.streamAck",
            { browserId, viewerId, seq },
            5000,
          );
        } catch {
          // Ignore ack errors when remote tab or connection already went away.
        }
      };
      void sendAck();
    }
  };

  const unsub = client.onNotification((method, params) => {
    if (method === "browser.opened") {
      const opened = parseDaemonBrowserOpenedNotification(params);
      if (!opened.ok) {
        return;
      }
      tabs.add(opened.value.browserId);
      sink.onPopupOpened(nodeId, opened.value);
      return;
    }

    const parsed = parseDaemonBrowserNotification(method, params, {
      maxFrameBytes: capabilities().maxFrameBytes,
    });
    if (!parsed.ok) {
      if (method === "browser.frame") {
        // Never leave the remote screencast inFlight=true when a frame is dropped here.
        ackDroppedFrame(params);
      }
      return;
    }
    const event = parsed.value;
    switch (event.kind) {
      case "frame":
        sink.onFrame(nodeId, event);
        return;
      case "state":
        sink.onState(nodeId, event);
        return;
      case "dialog":
        sink.onDialog(nodeId, event);
        return;
      case "selectPopup":
        sink.onSelectPopup(nodeId, event);
        return;
      case "download":
        sink.onDownload(nodeId, event);
        return;
      case "closed":
        tabs.delete(event.browserId);
        sink.onClosed(nodeId, event);
        return;
      default: {
        const unreachable: never = event;
        void unreachable;
      }
    }
  });

  return {
    nodeId,
    kind: "ssh",
    label: client.label,
    ...(client.aliases !== undefined ? { aliases: client.aliases } : {}),
    machineId: client.machineId,
    platform: client.platform,
    arch: client.arch,
    status,
    capabilities,
    view(isWorkspaceDefault: boolean): BrowserNodeView {
      const probed = lastProbe;
      return {
        nodeId,
        kind: "ssh",
        label: client.label,
        machineId: client.machineId,
        platform: client.platform,
        arch: client.arch,
        status: status(),
        isWorkspaceDefault,
        defaultMode: probed?.defaultMode ?? "managed",
        supportedModes: probed?.supportedModes ?? ["managed", "attach"],
        ...(probed?.browserVersion !== undefined
          ? { browserVersion: probed.browserVersion }
          : {}),
        activeTabs: tabs.size,
        capabilities: capabilities(),
        ...(probed !== null && probed.diagnostics.length > 0
          ? { diagnostics: probed.diagnostics }
          : {}),
      };
    },
    async probe(
      params?: BrowserNodeProbeParams,
    ): Promise<BrowserNodeProbeReply> {
      requireOnline();
      const reply = await client.request("browser.probe", params ?? {}, 15_000);
      lastProbe = reply;
      return reply;
    },
    async open(params: BrowserNodeOpenInput): Promise<BrowserNodeOpenReply> {
      requireOnline();
      const reply = await client.request("browser.open", params, 30_000);
      tabs.add(reply.browserId);
      return reply;
    },
    async close(
      params: BrowserNodeCloseParams,
    ): Promise<BrowserNodeCloseReply> {
      tabs.delete(params.browserId);
      if (!client.isOnline()) {
        return { closed: false };
      }
      const reply = await client.request("browser.close", params, 15_000);
      return reply;
    },
    async command(
      params: BrowserNodeCommandParams & { readonly workspaceRoot?: string },
    ): Promise<BrowserCommandResult> {
      requireOnline();
      const reply = await client.request(
        "browser.command",
        {
          browserId: params.browserId,
          command: params.command,
          actor: params.actor,
        },
        60_000,
      );
      return reply;
    },
    async streamAttach(
      params: BrowserNodeStreamAttachParams,
    ): Promise<BrowserNodeStreamAttachReply> {
      requireOnline();
      const reply = await client.request(
        "browser.streamAttach",
        params,
        15_000,
      );
      return reply;
    },
    async streamDetach(
      params: BrowserNodeStreamDetachParams,
    ): Promise<BrowserNodeStreamDetachReply> {
      if (!client.isOnline()) {
        return { detached: false };
      }
      const reply = await client.request(
        "browser.streamDetach",
        params,
        15_000,
      );
      return reply;
    },
    async streamAck(
      params: BrowserNodeStreamAckParams,
    ): Promise<BrowserNodeStreamAckReply> {
      requireOnline();
      const reply = await client.request("browser.streamAck", params, 10_000);
      return reply;
    },
    dispose(): void {
      unsub();
      tabs.clear();
    },
  };
}

/* ----------------------------------------------------- Client reverse node */

interface PendingClientCommand {
  readonly kind: BrowserHostCommand["kind"];
  readonly resolve: (result: BrowserHostCommandResult) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function createClientBrowserNode(options: {
  readonly nodeId: string;
  readonly registration: BrowserHostArgs["register"];
  readonly ownerSocketId: number | undefined;
  readonly wire: Wire;
  readonly now: () => number;
  readonly commandTimeoutMs: number;
}): ClientBrowserNodeHandle {
  const { nodeId, registration, ownerSocketId, wire, now, commandTimeoutMs } =
    options;
  const supportedModes = [...registration.supportedModes];
  const nodeCapabilities: BrowserNodeCapabilities = {
    ...registration.capabilities,
    maxFrameBytes: Math.min(
      registration.capabilities.maxFrameBytes,
      BROWSER_MAX_FRAME_BYTES,
    ),
  };
  const pending = new Map<string, PendingClientCommand>();
  const tabs = new Set<string>();
  let disposed = false;

  const offTarget = wire.stateOf(`browserHost.commands.${nodeId}`, {
    project: () => ({
      sections: {
        status: {
          nodeId,
          active: !disposed,
        },
      },
      revisions: {
        status: disposed ? "closed" : "active",
      },
    }),
  });

  const sendCommand = async (
    command: BrowserHostCommand,
  ): Promise<BrowserHostCommandResult> => {
    if (disposed) {
      throw new Refusal(
        "browser_unavailable",
        `Client browser node "${nodeId}" is offline`,
      );
    }
    const commandId = `cmd_${randomUUID().slice(0, 12)}`;
    const payload: BrowserHostCommandEvent = {
      nodeId,
      commandId,
      command,
      issuedAt: now(),
    };
    const target = browserHostCommandTarget(nodeId);

    const reply = await new Promise<BrowserHostCommandResult>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.delete(commandId)) {
            reject(
              new Refusal(
                "browser_timeout",
                `Client browser node "${nodeId}" timed out executing "${command.kind}"`,
              ),
            );
          }
        }, commandTimeoutMs);
        timer.unref();

        pending.set(commandId, {
          kind: command.kind,
          resolve,
          reject,
          timer,
        });

        if (ownerSocketId !== undefined) {
          // Reverse commands must only reach the registered owner socket (never broadcast globally).
          const delivered = wire.eventTo(
            ownerSocketId,
            target,
            BROWSER_HOST_COMMAND_EVENT_NAME,
            payload,
          );
          if (!delivered) {
            clearTimeout(timer);
            pending.delete(commandId);
            reject(
              new Refusal(
                "browser_unavailable",
                `Client browser node "${nodeId}" owner socket is not subscribed to ${target}`,
              ),
            );
          }
          return;
        }
        wire.event(target, BROWSER_HOST_COMMAND_EVENT_NAME, payload, false);
      },
    );
    return reply;
  };

  return {
    nodeId,
    kind: "client",
    label: registration.label,
    platform: registration.platform,
    arch: registration.arch,
    ownerSocketId,
    status(): BrowserNodeStatus {
      return disposed ? "offline" : "ready";
    },
    capabilities(): BrowserNodeCapabilities {
      return nodeCapabilities;
    },
    hasTab(browserId: string): boolean {
      return tabs.has(browserId);
    },
    noteTabClosed(browserId: string): void {
      tabs.delete(browserId);
    },
    view(isWorkspaceDefault: boolean): BrowserNodeView {
      return {
        nodeId,
        kind: "client",
        label: registration.label,
        platform: registration.platform,
        arch: registration.arch,
        status: disposed ? "offline" : "ready",
        isWorkspaceDefault,
        defaultMode: registration.defaultMode,
        supportedModes,
        ...(registration.browserVersion !== undefined
          ? { browserVersion: registration.browserVersion }
          : {}),
        activeTabs: tabs.size,
        capabilities: nodeCapabilities,
        ...(registration.diagnostics !== undefined &&
        registration.diagnostics.length > 0
          ? { diagnostics: registration.diagnostics }
          : {}),
      };
    },
    async probe(
      params?: BrowserNodeProbeParams,
    ): Promise<BrowserNodeProbeReply> {
      const res = await sendCommand({
        kind: "probe",
        ...(params?.checkAttachPort !== undefined
          ? { checkAttachPort: params.checkAttachPort }
          : {}),
      });
      if (res.kind !== "probe") {
        throw new Refusal(
          "runtime_error",
          `Client node "${nodeId}" returned "${res.kind}" for probe`,
        );
      }
      const { kind: _kind, ...reply } = res;
      return reply;
    },
    async open(params: BrowserNodeOpenInput): Promise<BrowserNodeOpenReply> {
      const res = await sendCommand({
        kind: "open",
        scope: params.scope,
        ...(params.url !== undefined ? { url: params.url } : {}),
        ...(params.mode !== undefined ? { mode: params.mode } : {}),
        ...(params.attachPort !== undefined
          ? { attachPort: params.attachPort }
          : {}),
        ...(params.profile !== undefined ? { profile: params.profile } : {}),
        ...(params.viewport !== undefined ? { viewport: params.viewport } : {}),
      });
      if (res.kind !== "open") {
        throw new Refusal(
          "runtime_error",
          `Client node "${nodeId}" returned "${res.kind}" for open`,
        );
      }
      tabs.add(res.browserId);
      const { kind: _kind, ...reply } = res;
      return reply;
    },
    async close(
      params: BrowserNodeCloseParams,
    ): Promise<BrowserNodeCloseReply> {
      tabs.delete(params.browserId);
      if (disposed) {
        return { closed: false };
      }
      const res = await sendCommand({
        kind: "close",
        browserId: params.browserId,
        ...(params.reason !== undefined ? { reason: params.reason } : {}),
      });
      if (res.kind !== "close") {
        throw new Refusal(
          "runtime_error",
          `Client node "${nodeId}" returned "${res.kind}" for close`,
        );
      }
      return { closed: res.closed };
    },
    async command(
      params: BrowserNodeCommandParams & { readonly workspaceRoot?: string },
    ): Promise<BrowserCommandResult> {
      if (params.command.kind === "upload") {
        throw new Refusal(
          "browser_policy_denied",
          "Host workspace file uploads are not supported on reverse desktop client nodes",
        );
      }
      const res = await sendCommand({
        kind: "command",
        browserId: params.browserId,
        command: params.command,
        actor: params.actor,
      });
      if (
        res.kind === "probe" ||
        res.kind === "open" ||
        res.kind === "close" ||
        res.kind === "streamAttach" ||
        res.kind === "streamDetach" ||
        res.kind === "streamAck"
      ) {
        throw new Refusal(
          "runtime_error",
          `Client node "${nodeId}" returned unexpected "${res.kind}" for command`,
        );
      }
      return res;
    },
    async streamAttach(
      params: BrowserNodeStreamAttachParams,
    ): Promise<BrowserNodeStreamAttachReply> {
      const res = await sendCommand({ kind: "streamAttach", ...params });
      if (res.kind !== "streamAttach") {
        throw new Refusal(
          "runtime_error",
          `Client node "${nodeId}" returned "${res.kind}" for streamAttach`,
        );
      }
      const { kind: _kind, ...reply } = res;
      return reply;
    },
    async streamDetach(
      params: BrowserNodeStreamDetachParams,
    ): Promise<BrowserNodeStreamDetachReply> {
      if (disposed) {
        return { detached: false };
      }
      const res = await sendCommand({ kind: "streamDetach", ...params });
      if (res.kind !== "streamDetach") {
        throw new Refusal(
          "runtime_error",
          `Client node "${nodeId}" returned "${res.kind}" for streamDetach`,
        );
      }
      return { detached: res.detached };
    },
    async streamAck(
      params: BrowserNodeStreamAckParams,
    ): Promise<BrowserNodeStreamAckReply> {
      const res = await sendCommand({ kind: "streamAck", ...params });
      if (res.kind !== "streamAck") {
        throw new Refusal(
          "runtime_error",
          `Client node "${nodeId}" returned "${res.kind}" for streamAck`,
        );
      }
      return { ok: res.ok };
    },
    resolveReply(
      commandId: string,
      reply:
        | { readonly ok: true; readonly result: BrowserHostCommandResult }
        | { readonly ok: false; readonly error: BrowserProtocolError },
    ): boolean {
      const item = pending.get(commandId);
      if (item === undefined) {
        return false;
      }
      pending.delete(commandId);
      clearTimeout(item.timer);
      if (reply.ok) {
        item.resolve(reply.result);
      } else {
        item.reject(protocolErrorToRefusal(reply.error));
      }
      return true;
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      const error = new Refusal(
        "browser_unavailable",
        `Client browser node "${nodeId}" disconnected`,
      );
      for (const [id, item] of pending) {
        clearTimeout(item.timer);
        item.reject(error);
        pending.delete(id);
      }
      tabs.clear();
      offTarget();
    },
  };
}
