/**
 * Local Node 24 companion process for desktop Scenario B reverse registration (`client` BrowserNode).
 *
 * Wraps the shared `@yuki/browser-engine` `BrowserNodeRunner` (`allowUpload: false`) and
 * `@yuki/client-contracts` `parseBrowserHostCommand`, speaking line-delimited JSON over stdio so
 * the desktop client can tunnel it over `/ws` or E2EE Relay without exposing tokens or
 * opening local ports.
 */
import {
  BROWSER_MAX_FRAME_BYTES,
  isValidLoopbackPort,
  parseBrowserHostCommand,
  type BrowserBackendMode,
  type BrowserDiagnostic,
  type BrowserHostArgs,
  type BrowserHostCommand,
  type BrowserHostCommandResult,
  type BrowserProfileView,
  type BrowserProtocolError,
  type BrowserTabState,
  type WorkspaceBrowserEvent,
} from "@yuki/client-contracts";
import { isRecord } from "@yuki/json";
import { homedir, hostname as osHostname } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import type { BrowserEngine } from "./engine";
import { createBrowserNodeRunner, toBrowserProtocolError } from "./node-runner";
import type { ProbeEnvironmentOptions } from "./runtime";
import type {
  BrowserDoctorReport,
  BrowserEngineOptions,
  EngineEvent,
  ManagedLaunchOptions,
} from "./types";

export const DEFAULT_MAX_TABS_PER_SCOPE = 5;
export const DEFAULT_MAX_TOTAL_TABS = 16;
export const DEFAULT_TAB_IDLE_TIMEOUT_MS = 45 * 60_000;
export const DEFAULT_BROWSER_IDLE_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_TAB_SWEEP_INTERVAL_MS = 60_000;
export const DEFAULT_ATTACH_PORT = 9222;
export const DEFAULT_CLIENT_COMMAND_TIMEOUT_MS = 30_000;

export interface LocalHostEngineFactoryInput {
  readonly mode: BrowserBackendMode;
  readonly attachPort?: number;
  readonly onEvent: (event: EngineEvent) => void;
}

/** Popup adoption event emitted when a page opens a child tab (`window.open` / `target="_blank"`). */
export interface CompanionPopupEvent {
  readonly kind: "popup";
  readonly browserId: string;
  readonly scope: string;
  readonly mode: BrowserBackendMode;
  readonly profile: BrowserProfileView;
  readonly state: BrowserTabState;
  readonly startedAt: number;
}

export type CompanionBrowserEvent = WorkspaceBrowserEvent | CompanionPopupEvent;

export type CompanionBrowserCommand =
  | Exclude<BrowserHostCommand, { readonly kind: "open" }>
  | (Extract<BrowserHostCommand, { readonly kind: "open" }> & {
      readonly workspaceRoot?: string;
    });

export interface BrowserHostCompanionOptions {
  /** Base data directory for managed Chromium profiles and isolated downloads. */
  readonly dataDir?: string;
  /** Default display label reported during registration (defaults to OS hostname). */
  readonly label?: string;
  /** Preferred backend mode (`"managed"` or `"attach"`). */
  readonly defaultMode?: BrowserBackendMode;
  /** Optional loopback Chrome `--remote-debugging-port` used when probing/attaching. */
  readonly attachPort?: number;
  /** Opt-in same-machine workspace uploads (enabled via `--allow-upload` for host/SSH companions only; desktop Scenario B keeps false). */
  readonly allowUpload?: boolean;
  readonly maxTabsPerScope?: number;
  readonly maxTotalTabs?: number;
  readonly tabIdleTimeoutMs?: number;
  readonly browserIdleTimeoutMs?: number;
  readonly tabSweepIntervalMs?: number;
  readonly managedLaunch?: ManagedLaunchOptions;
  readonly platform?: "linux" | "darwin" | "win32";
  readonly arch?: string;
  readonly now?: () => number;
  readonly onEvent?: (event: CompanionBrowserEvent) => void;
  /** Optional engine factory for deterministic tests. */
  readonly createLocalEngine?: (
    input: LocalHostEngineFactoryInput,
  ) => BrowserEngine;
  /** Optional environment probe override for deterministic tests. */
  readonly probeEnvironment?: (
    options?: ProbeEnvironmentOptions,
  ) => Promise<BrowserDoctorReport>;
  /** Optional attach-port probe override for deterministic tests. */
  readonly probeAttach?: (
    port: number,
    timeoutMs: number,
  ) => Promise<{ readonly wsUrl: string; readonly browserVersion?: string }>;
}

export interface BrowserHostCompanion {
  /** Probe local Chrome/Chromium availability and build the `browserHost.register` payload. */
  probeRegistration(): Promise<BrowserHostArgs["register"]>;
  /** Execute one reverse command sent by a remote Yuki host over `/ws` or Relay. */
  handleCommand(
    command: CompanionBrowserCommand,
  ): Promise<BrowserHostCommandResult>;
  /** Tear down managed Chromium processes and release all resources (never kills attached Chrome). */
  dispose(): Promise<void>;
}

/** Outbound NDJSON frame written by the companion to stdout. */
export type CompanionOutboundFrame =
  | {
      readonly type: "ready";
      readonly registration: BrowserHostArgs["register"];
    }
  | {
      readonly type: "result";
      readonly commandId: string;
      readonly ok: true;
      readonly result: BrowserHostCommandResult;
    }
  | {
      readonly type: "result";
      readonly commandId: string;
      readonly ok: false;
      readonly error: BrowserProtocolError;
    }
  | {
      readonly type: "event";
      readonly event: CompanionBrowserEvent;
    }
  | {
      readonly type: "fatal";
      readonly message: string;
    };

/** Inbound NDJSON frame sent by the desktop client to companion stdin. */
export type CompanionInboundFrame =
  | {
      readonly type: "command";
      readonly commandId: string;
      readonly command: CompanionBrowserCommand;
    }
  | {
      readonly type: "shutdown";
    };

function firstNonEmpty(...values: readonly (string | undefined)[]): string {
  for (const value of values) {
    if (value !== undefined) {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return "";
}

function shutdownProcessStdin(): void {
  process.stdin.destroy();
}

export function errorToProtocolError(error: unknown): BrowserProtocolError {
  return toBrowserProtocolError(error);
}

/**
 * Create a programmatic Scenario B desktop companion instance wrapping `BrowserNodeRunner`.
 * Safe to embed directly in tests or drive over stdio via `runBrowserCompanionStdio`.
 */
export function createBrowserHostCompanion(
  options: BrowserHostCompanionOptions = {},
): BrowserHostCompanion {
  const platform =
    options.platform ??
    (process.platform === "darwin" || process.platform === "win32"
      ? process.platform
      : "linux");
  const arch = options.arch ?? process.arch;
  const label = firstNonEmpty(options.label, osHostname(), "Desktop Browser");
  const dataDir = firstNonEmpty(
    options.dataDir,
    process.env.YUKI_DATA_DIR,
    join(homedir(), ".yuki"),
  );
  const preferredMode: BrowserBackendMode = options.defaultMode ?? "managed";
  const defaultAttachPort =
    options.attachPort !== undefined && isValidLoopbackPort(options.attachPort)
      ? options.attachPort
      : undefined;

  const allowUpload = options.allowUpload === true;
  const emitEvent = (event: CompanionBrowserEvent): void => {
    options.onEvent?.(event);
  };

  const createLocalEngine = options.createLocalEngine;
  const runner = createBrowserNodeRunner({
    dataDir,
    platform,
    allowUpload,
    defaultAttachPort: defaultAttachPort ?? DEFAULT_ATTACH_PORT,
    maxTabsPerScope: options.maxTabsPerScope ?? DEFAULT_MAX_TABS_PER_SCOPE,
    maxTotalTabs: options.maxTotalTabs ?? DEFAULT_MAX_TOTAL_TABS,
    tabIdleTimeoutMs: options.tabIdleTimeoutMs ?? DEFAULT_TAB_IDLE_TIMEOUT_MS,
    browserIdleTimeoutMs:
      options.browserIdleTimeoutMs ?? DEFAULT_BROWSER_IDLE_TIMEOUT_MS,
    tabSweepIntervalMs:
      options.tabSweepIntervalMs ?? DEFAULT_TAB_SWEEP_INTERVAL_MS,
    ...(options.managedLaunch !== undefined
      ? { managedLaunch: options.managedLaunch }
      : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    onFrame: (frame): void => {
      emitEvent({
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
      emitEvent({ kind: "state", state: event.state });
    },
    onSelectPopup: (event): void => {
      emitEvent({
        kind: "selectPopup",
        browserId: event.browserId,
        popupId: event.popupId,
        bounds: event.bounds,
        multiple: event.multiple,
        options: event.options,
      });
    },
    onDownload: (event): void => {
      emitEvent({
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
      emitEvent({
        kind: "closed",
        browserId: event.browserId,
        reason: event.reason,
        ...(event.message !== undefined ? { message: event.message } : {}),
      });
    },
    onPopupOpened: (opened): void => {
      emitEvent({
        kind: "popup",
        browserId: opened.browserId,
        scope: opened.scope,
        mode: opened.mode,
        profile: opened.profile,
        state: opened.state,
        startedAt: opened.startedAt,
      });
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
    ...(options.probeEnvironment !== undefined
      ? { probeEnvironment: options.probeEnvironment }
      : {}),
    ...(options.probeAttach !== undefined
      ? { probeAttach: options.probeAttach }
      : {}),
  });

  return {
    async probeRegistration(): Promise<BrowserHostArgs["register"]> {
      const checkPort =
        defaultAttachPort ??
        (preferredMode === "attach" ? DEFAULT_ATTACH_PORT : undefined);
      const probed = await runner.probe(
        checkPort !== undefined ? { checkAttachPort: checkPort } : undefined,
      );
      const supportedModes: BrowserBackendMode[] = [...probed.supportedModes];
      if (supportedModes.length === 0) {
        supportedModes.push("managed", "attach");
      }
      let chosenDefault: BrowserBackendMode = supportedModes[0] ?? "attach";
      if (supportedModes.includes(preferredMode)) {
        chosenDefault = preferredMode;
      } else if (supportedModes.includes(probed.defaultMode)) {
        chosenDefault = probed.defaultMode;
      }
      const diagnostics: BrowserDiagnostic[] = [...probed.diagnostics];
      return {
        label,
        platform,
        arch,
        defaultMode: chosenDefault,
        supportedModes,
        ...(probed.browserVersion !== undefined
          ? { browserVersion: probed.browserVersion }
          : {}),
        capabilities: {
          ...probed.capabilities,
          maxFrameBytes: Math.min(
            probed.capabilities.maxFrameBytes,
            BROWSER_MAX_FRAME_BYTES,
          ),
        },
        ...(diagnostics.length > 0 ? { diagnostics } : {}),
      };
    },

    async handleCommand(
      command: CompanionBrowserCommand,
    ): Promise<BrowserHostCommandResult> {
      switch (command.kind) {
        case "probe": {
          const checkAttachPort = command.checkAttachPort ?? defaultAttachPort;
          const reply = await runner.probe(
            checkAttachPort !== undefined ? { checkAttachPort } : undefined,
          );
          return { kind: "probe", ...reply };
        }
        case "open": {
          const mode = command.mode ?? preferredMode;
          const attachPort =
            mode === "attach"
              ? (command.attachPort ?? defaultAttachPort ?? DEFAULT_ATTACH_PORT)
              : undefined;
          const workspaceRoot =
            allowUpload &&
            command.workspaceRoot !== undefined &&
            command.workspaceRoot.trim().length > 0
              ? command.workspaceRoot.trim()
              : undefined;
          const reply = await runner.open({
            scope: command.scope,
            ...(command.url !== undefined ? { url: command.url } : {}),
            mode,
            ...(attachPort !== undefined ? { attachPort } : {}),
            ...(command.profile !== undefined
              ? { profile: command.profile }
              : {}),
            ...(command.viewport !== undefined
              ? { viewport: command.viewport }
              : {}),
            ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
          });
          return { kind: "open", ...reply };
        }
        case "close": {
          const reply = await runner.close({
            browserId: command.browserId,
            ...(command.reason !== undefined ? { reason: command.reason } : {}),
          });
          return { kind: "close", ...reply };
        }
        case "command": {
          const reply = await runner.command({
            browserId: command.browserId,
            command: command.command,
            actor: command.actor,
          });
          return reply;
        }
        case "streamAttach": {
          const reply = await runner.streamAttach({
            browserId: command.browserId,
            viewerId: command.viewerId,
            viewport: command.viewport,
            ...(command.quality !== undefined
              ? { quality: command.quality }
              : {}),
            ...(command.maxFrameBytes !== undefined
              ? { maxFrameBytes: command.maxFrameBytes }
              : {}),
          });
          return { kind: "streamAttach", ...reply };
        }
        case "streamDetach": {
          const reply = await runner.streamDetach({
            browserId: command.browserId,
            viewerId: command.viewerId,
          });
          return { kind: "streamDetach", ...reply };
        }
        case "streamAck": {
          const reply = runner.streamAck({
            browserId: command.browserId,
            viewerId: command.viewerId,
            seq: command.seq,
          });
          return { kind: "streamAck", ...reply };
        }
        default: {
          const unreachable: never = command;
          return unreachable;
        }
      }
    },

    async dispose(): Promise<void> {
      await runner.dispose();
    },
  };
}

function parseInboundFrame(line: string):
  | CompanionInboundFrame
  | {
      readonly type: "invalidCommand";
      readonly commandId: string;
      readonly error: string;
    }
  | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: unknown = undefined;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  if (parsed.type === "shutdown") {
    return { type: "shutdown" };
  }
  if (
    parsed.type === "command" &&
    typeof parsed.commandId === "string" &&
    parsed.commandId.length > 0
  ) {
    const command = parseBrowserHostCommand(parsed.command);
    if (!command.ok) {
      return {
        type: "invalidCommand",
        commandId: parsed.commandId,
        error: command.error,
      };
    }
    if (
      command.value.kind === "open" &&
      isRecord(parsed.command) &&
      parsed.command.workspaceRoot !== undefined
    ) {
      if (
        typeof parsed.command.workspaceRoot !== "string" ||
        parsed.command.workspaceRoot.trim().length === 0
      ) {
        return {
          type: "invalidCommand",
          commandId: parsed.commandId,
          error: "open.workspaceRoot must be a non-empty string",
        };
      }
      return {
        type: "command",
        commandId: parsed.commandId,
        command: {
          ...command.value,
          workspaceRoot: parsed.command.workspaceRoot.trim(),
        },
      };
    }
    return {
      type: "command",
      commandId: parsed.commandId,
      command: command.value,
    };
  }
  return null;
}

export interface CompanionStdioOptions extends BrowserHostCompanionOptions {
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
}

/**
 * Run the browser companion over line-delimited JSON stdio until `shutdown` or `input` EOF.
 * Resolves only after all managed Chromium child processes have been cleanly terminated.
 */
export async function runBrowserCompanionStdio(
  options: CompanionStdioOptions = {},
): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  let closed = false;

  const writeFrame = (frame: CompanionOutboundFrame): void => {
    if (closed) {
      return;
    }
    try {
      output.write(`${JSON.stringify(frame)}\n`);
    } catch {
      // Output pipe closed; shutdown handler below will clean up.
    }
  };

  const companion = createBrowserHostCompanion({
    ...options,
    onEvent: (event): void => {
      writeFrame({ type: "event", event });
    },
  });

  try {
    const registration = await companion.probeRegistration();
    writeFrame({ type: "ready", registration });
  } catch (error: unknown) {
    writeFrame({
      type: "fatal",
      message: error instanceof Error ? error.message : String(error),
    });
    await companion.dispose();
    return;
  }

  const rl = createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();

  await new Promise<void>((resolve) => {
    const finish = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      rl.close();
      resolve();
    };

    rl.on("line", (line) => {
      const frame = parseInboundFrame(line);
      if (frame === null) {
        return;
      }
      if (frame.type === "shutdown") {
        finish();
        return;
      }
      if (frame.type === "invalidCommand") {
        writeFrame({
          type: "result",
          commandId: frame.commandId,
          ok: false,
          error: { code: "bad_request", message: frame.error },
        });
        return;
      }
      const task = (async (): Promise<void> => {
        try {
          const result = await companion.handleCommand(frame.command);
          writeFrame({
            type: "result",
            commandId: frame.commandId,
            ok: true,
            result,
          });
        } catch (error: unknown) {
          writeFrame({
            type: "result",
            commandId: frame.commandId,
            ok: false,
            error: errorToProtocolError(error),
          });
        }
      })().finally(() => {
        inFlight.delete(task);
      });
      inFlight.add(task);
    });

    rl.once("close", finish);
    input.once("end", finish);
    input.once("close", finish);
  });

  await Promise.allSettled(inFlight);
  await companion.dispose();
}

export function parseCompanionCliArgs(argv: readonly string[]): {
  readonly defaultMode?: BrowserBackendMode;
  readonly attachPort?: number;
  readonly label?: string;
  readonly dataDir?: string;
  readonly allowUpload?: boolean;
} {
  let defaultMode: BrowserBackendMode | undefined = undefined;
  let attachPort: number | undefined = undefined;
  let label: string | undefined = undefined;
  let dataDir: string | undefined = undefined;
  let allowUpload: boolean | undefined = undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const val = eq === -1 ? argv[i + 1] : arg.slice(eq + 1);
    if (name === "--mode" && (val === "managed" || val === "attach")) {
      defaultMode = val;
      if (eq === -1) {
        i += 1;
      }
    } else if (name === "--attach-port" && val !== undefined) {
      const parsed = Number(val);
      if (isValidLoopbackPort(parsed)) {
        attachPort = parsed;
      }
      if (eq === -1) {
        i += 1;
      }
    } else if (name === "--label" && val !== undefined && val.trim() !== "") {
      label = val.trim();
      if (eq === -1) {
        i += 1;
      }
    } else if (
      name === "--data-dir" &&
      val !== undefined &&
      val.trim() !== ""
    ) {
      dataDir = val.trim();
      if (eq === -1) {
        i += 1;
      }
    } else if (name === "--allow-upload") {
      if (eq === -1 || val === "true" || val === "1") {
        allowUpload = true;
      } else if (val === "false" || val === "0") {
        allowUpload = false;
      }
    }
  }

  return {
    ...(defaultMode !== undefined ? { defaultMode } : {}),
    ...(attachPort !== undefined ? { attachPort } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(allowUpload !== undefined ? { allowUpload } : {}),
  };
}

export async function runBrowserCompanionCli(
  argv: readonly string[],
): Promise<void> {
  const parsed = parseCompanionCliArgs(argv);
  process.on("SIGINT", shutdownProcessStdin);
  process.on("SIGTERM", shutdownProcessStdin);
  process.on("SIGHUP", shutdownProcessStdin);
  await runBrowserCompanionStdio(parsed);
}
