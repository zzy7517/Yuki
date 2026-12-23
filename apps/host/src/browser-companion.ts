/**
 * Local Node 24 companion process for desktop Scenario B reverse registration (`client` BrowserNode).
 *
 * Runs `@yuki/browser-engine` locally on the user's desktop (supporting managed Chromium and
 * loopback `--remote-debugging-port` Chrome attach; never Aside), enforces every EMBRACE security
 * guardrail (URL allowlist, loopback-only attach, upload fail-closed, `secretTaint` hard blocks,
 * sensitive header stripping, ack-gated `<= 256 KiB` Screencast frames), and speaks line-delimited
 * JSON over stdio so the desktop client can tunnel it over `/ws` or E2EE `apps/relay` without
 * exposing tokens or opening local ports.
 */
import type { BrowserEngine, ManagedLaunchOptions } from "@yuki/browser-engine";
import {
  BROWSER_MAX_FRAME_BYTES,
  isValidLoopbackPort,
  type BrowserBackendMode,
  type BrowserDiagnostic,
  type BrowserErrorCode,
  type BrowserHostArgs,
  type BrowserHostCommand,
  type BrowserHostCommandResult,
  type BrowserProtocolError,
  type WorkspaceBrowserEvent,
} from "@yuki/client-contracts";
import { homedir, hostname as osHostname } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import {
  createLocalBrowserNode,
  DEFAULT_ATTACH_PORT,
  DEFAULT_BROWSER_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_TABS_PER_SCOPE,
  DEFAULT_MAX_TOTAL_TABS,
  DEFAULT_TAB_IDLE_TIMEOUT_MS,
  DEFAULT_TAB_SWEEP_INTERVAL_MS,
  toBrowserRefusal,
  type BrowserNodeEventSink,
  type LocalHostEngineFactoryInput,
} from "./tasks/browser-nodes";
import { Refusal } from "./wire";

export interface BrowserHostCompanionOptions {
  /** Base data directory for managed Chromium profiles and isolated downloads. */
  readonly dataDir?: string;
  /** Default display label reported during registration (defaults to OS hostname). */
  readonly label?: string;
  /** Preferred backend mode (`"managed"` or `"attach"`). */
  readonly defaultMode?: BrowserBackendMode;
  /** Optional loopback Chrome `--remote-debugging-port` used when probing/attaching. */
  readonly attachPort?: number;
  readonly maxTabsPerScope?: number;
  readonly maxTotalTabs?: number;
  readonly tabIdleTimeoutMs?: number;
  readonly browserIdleTimeoutMs?: number;
  readonly tabSweepIntervalMs?: number;
  readonly managedLaunch?: ManagedLaunchOptions;
  readonly platform?: "linux" | "darwin" | "win32";
  readonly arch?: string;
  readonly now?: () => number;
  readonly onEvent?: (event: WorkspaceBrowserEvent) => void;
  /** Optional engine factory for deterministic tests. */
  readonly createLocalEngine?: (
    input: LocalHostEngineFactoryInput,
  ) => BrowserEngine;
}

export interface BrowserHostCompanion {
  /** Probe local Chrome/Chromium availability and build the `browserHost.register` payload. */
  probeRegistration(): Promise<BrowserHostArgs["register"]>;
  /** Execute one reverse command sent by a remote Yuki host over `/ws` or `apps/relay`. */
  handleCommand(command: BrowserHostCommand): Promise<BrowserHostCommandResult>;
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
      readonly event: WorkspaceBrowserEvent;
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
      readonly command: BrowserHostCommand;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toBrowserErrorCode(code: string): BrowserErrorCode {
  switch (code) {
    case "unknown_browser":
    case "browser_unavailable":
    case "browser_policy_denied":
    case "browser_control_conflict":
    case "browser_limit_reached":
    case "browser_timeout":
    case "bad_request":
    case "runtime_error":
      return code;
    default:
      return "runtime_error";
  }
}

export function errorToProtocolError(error: unknown): BrowserProtocolError {
  const refusal = toBrowserRefusal(error);
  return {
    code: toBrowserErrorCode(refusal.problem.code),
    message: refusal.message,
  };
}

/**
 * Create a programmatic Scenario B desktop companion instance wrapping `@yuki/browser-engine`.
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

  const emitEvent = (event: WorkspaceBrowserEvent): void => {
    options.onEvent?.(event);
  };

  const sink: BrowserNodeEventSink = {
    onFrame: (_nodeId, event): void => {
      emitEvent(event);
    },
    onState: (_nodeId, event): void => {
      emitEvent(event);
    },
    onDialog: (_nodeId, event): void => {
      emitEvent(event);
    },
    onSelectPopup: (_nodeId, event): void => {
      emitEvent(event);
    },
    onDownload: (_nodeId, event): void => {
      emitEvent(event);
    },
    onClosed: (_nodeId, event): void => {
      emitEvent(event);
    },
    onPopupOpened: (_nodeId, opened): void => {
      emitEvent({ kind: "state", state: opened.state });
    },
  };

  const node = createLocalBrowserNode({
    machineId: "client-local",
    label,
    dataDir,
    now: options.now ?? Date.now,
    sink,
    maxTabsPerScope: options.maxTabsPerScope ?? DEFAULT_MAX_TABS_PER_SCOPE,
    maxTotalTabs: options.maxTotalTabs ?? DEFAULT_MAX_TOTAL_TABS,
    tabIdleTimeoutMs: options.tabIdleTimeoutMs ?? DEFAULT_TAB_IDLE_TIMEOUT_MS,
    browserIdleTimeoutMs:
      options.browserIdleTimeoutMs ?? DEFAULT_BROWSER_IDLE_TIMEOUT_MS,
    tabSweepIntervalMs:
      options.tabSweepIntervalMs ?? DEFAULT_TAB_SWEEP_INTERVAL_MS,
    managedLaunch: options.managedLaunch,
    platform,
    arch,
    createLocalEngine: options.createLocalEngine,
  });

  return {
    async probeRegistration(): Promise<BrowserHostArgs["register"]> {
      const checkPort =
        defaultAttachPort ??
        (preferredMode === "attach" ? DEFAULT_ATTACH_PORT : undefined);
      const probed = await node.probe(
        checkPort !== undefined ? { checkAttachPort: checkPort } : undefined,
      );
      const supportedModes: BrowserBackendMode[] = [...probed.supportedModes];
      if (supportedModes.length === 0) {
        supportedModes.push("managed", "attach");
      }
      const chosenDefault: BrowserBackendMode = supportedModes.includes(
        preferredMode,
      )
        ? preferredMode
        : probed.defaultMode;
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
      command: BrowserHostCommand,
    ): Promise<BrowserHostCommandResult> {
      switch (command.kind) {
        case "probe": {
          const checkAttachPort = command.checkAttachPort ?? defaultAttachPort;
          const reply = await node.probe(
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
          const reply = await node.open({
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
          });
          return { kind: "open", ...reply };
        }
        case "close": {
          const reply = await node.close({
            browserId: command.browserId,
            ...(command.reason !== undefined ? { reason: command.reason } : {}),
          });
          return { kind: "close", ...reply };
        }
        case "command": {
          // Reverse client nodes never accept host workspace paths for file upload.
          if (command.command.kind === "upload") {
            throw new Refusal(
              "browser_policy_denied",
              "Host workspace file uploads are not supported on reverse desktop client nodes",
            );
          }
          const reply = await node.command({
            browserId: command.browserId,
            command: command.command,
            actor: command.actor,
          });
          return reply;
        }
        case "streamAttach": {
          const reply = await node.streamAttach({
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
          const reply = await node.streamDetach({
            browserId: command.browserId,
            viewerId: command.viewerId,
          });
          return { kind: "streamDetach", ...reply };
        }
        case "streamAck": {
          const reply = await node.streamAck({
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
      await node.dispose?.();
    },
  };
}

function isBrowserHostCommand(value: unknown): value is BrowserHostCommand {
  if (!isRecord(value) || typeof value.kind !== "string") {
    return false;
  }
  switch (value.kind) {
    case "probe":
    case "open":
    case "close":
    case "command":
    case "streamAttach":
    case "streamDetach":
    case "streamAck":
      return true;
    default:
      return false;
  }
}

function parseInboundFrame(line: string): CompanionInboundFrame | null {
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
    parsed.commandId.length > 0 &&
    isBrowserHostCommand(parsed.command)
  ) {
    return {
      type: "command",
      commandId: parsed.commandId,
      command: parsed.command,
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
  } catch (error) {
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
      const task = (async (): Promise<void> => {
        try {
          const result = await companion.handleCommand(frame.command);
          writeFrame({
            type: "result",
            commandId: frame.commandId,
            ok: true,
            result,
          });
        } catch (error) {
          const protocolError =
            isRecord(error) &&
            typeof error.code === "string" &&
            typeof error.message === "string"
              ? {
                  code: toBrowserErrorCode(error.code),
                  message: error.message,
                }
              : errorToProtocolError(error);
          writeFrame({
            type: "result",
            commandId: frame.commandId,
            ok: false,
            error: protocolError,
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
} {
  let defaultMode: BrowserBackendMode | undefined = undefined;
  let attachPort: number | undefined = undefined;
  let label: string | undefined = undefined;
  let dataDir: string | undefined = undefined;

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
    }
  }

  return {
    ...(defaultMode !== undefined ? { defaultMode } : {}),
    ...(attachPort !== undefined ? { attachPort } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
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
