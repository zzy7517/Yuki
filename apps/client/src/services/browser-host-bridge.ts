/**
 * Desktop client Scenario B reverse-registration bridge (`browserHost.*`).
 *
 * Explicitly opt-in (defaults to `enabled: false`). When enabled by the user on a desktop
 * platform, spawns the local Node 24 `@yuki/browser-engine` companion process over stdio,
 * registers this desktop as a `"client"` `BrowserNode` on the connected Yuki host (working
 * identically over direct `/ws` and E2EE `apps/relay`), tunnels reverse commands and ack-gated
 * events, and automatically unregisters + terminates managed Chromium on toggle-off, disconnect,
 * host switch, or app exit.
 */
import {
  BROWSER_HOST_COMMAND_EVENT_NAME,
  isValidLoopbackPort,
  type BrowserBackendMode,
  type BrowserDiagnostic,
  type BrowserHostArgs,
  type BrowserHostCommandEvent,
  type BrowserHostCommandResult,
  type BrowserProtocolError,
  type WorkspaceBrowserEvent,
} from "@yuki/client-contracts";
import type { DesktopHostCommand } from "@yuki/client-contracts/host-launcher";
import type { ChildProcess, SpawnOptions } from "process";
import { spawn as spawnChild } from "process";
import {
  cleanup,
  context,
  effect,
  platform,
  signal,
  Storage,
  untracked,
} from "nsh";
import { packagedBrowserAgentCommand } from "../../packaged-host-bootstrap";
import { uiText } from "../i18n";
import { isFlatpak } from "./flatpak";
import type { useHost } from "./host";
import { logProblem, problemText } from "./problem-text";
import { readStored } from "./stored";

const STORAGE_KEY = "yuki.desktopBrowserNode";
const DEFAULT_ATTACH_PORT = 9222;
const SHUTDOWN_KILL_GRACE_MS = 1_500;
const STARTUP_TIMEOUT_MS = 20_000;

export type DesktopBrowserNodeStatus =
  | "off"
  | "starting"
  | "registered"
  | "error";

export interface DesktopBrowserNodeConfig {
  readonly enabled: boolean;
  readonly mode: BrowserBackendMode;
  readonly attachPort: number;
  readonly label: string;
}

export interface BrowserHostBridgeOptions {
  readonly canRun?: boolean;
  readonly command?: () => DesktopHostCommand | undefined;
  readonly spawnProcess?: (
    command: string,
    args: string[],
    options: SpawnOptions,
  ) => ChildProcess;
  readonly loadStored?: () => Promise<string | null>;
  readonly saveStored?: (raw: string) => Promise<void>;
}

const DEFAULT_CONFIG: DesktopBrowserNodeConfig = {
  enabled: false,
  mode: "managed",
  attachPort: DEFAULT_ATTACH_PORT,
  label: "",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseDesktopBrowserNodeConfig(
  raw: string | null | undefined,
): DesktopBrowserNodeConfig {
  if (!raw) return DEFAULT_CONFIG;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return DEFAULT_CONFIG;
    const enabled = parsed.enabled === true;
    const mode: BrowserBackendMode =
      parsed.mode === "attach" ? "attach" : "managed";
    const rawPort =
      typeof parsed.attachPort === "number"
        ? parsed.attachPort
        : DEFAULT_ATTACH_PORT;
    const attachPort = isValidLoopbackPort(rawPort)
      ? rawPort
      : DEFAULT_ATTACH_PORT;
    const label =
      typeof parsed.label === "string" ? parsed.label.trim().slice(0, 64) : "";
    return { enabled, mode, attachPort, label };
  } catch {
    return DEFAULT_CONFIG;
  }
}

type CompanionFrame =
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

function parseCompanionFrame(line: string): CompanionFrame | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string") return null;
  if (parsed.type === "ready" && isRecord(parsed.registration)) {
    return parsed as unknown as CompanionFrame;
  }
  if (
    parsed.type === "result" &&
    typeof parsed.commandId === "string" &&
    typeof parsed.ok === "boolean"
  ) {
    return parsed as unknown as CompanionFrame;
  }
  if (parsed.type === "event" && isRecord(parsed.event)) {
    return parsed as unknown as CompanionFrame;
  }
  if (parsed.type === "fatal" && typeof parsed.message === "string") {
    return { type: "fatal", message: parsed.message };
  }
  return null;
}

function isHostCommandEvent(data: unknown): data is BrowserHostCommandEvent {
  return (
    isRecord(data) &&
    typeof data.nodeId === "string" &&
    typeof data.commandId === "string" &&
    isRecord(data.command) &&
    typeof data.command.kind === "string"
  );
}

export function createBrowserHostBridge(
  host: Pick<
    ReturnType<typeof useHost>,
    "state" | "can" | "call" | "onEvent" | "subscriptionWire"
  >,
  options: BrowserHostBridgeOptions = {},
) {
  const isDesktop = ["macos", "linux", "windows"].includes(platform.os);
  const canRun = options.canRun ?? (isDesktop && !isFlatpak);
  const resolveCommand = options.command ?? packagedBrowserAgentCommand;
  const spawnProc = options.spawnProcess ?? spawnChild;
  const loadStored = options.loadStored ?? (() => readStored(STORAGE_KEY));
  const saveStored =
    options.saveStored ??
    ((raw: string) => Storage.setItem(STORAGE_KEY, raw).catch(() => {}));

  const config = signal<DesktopBrowserNodeConfig>(DEFAULT_CONFIG);
  const status = signal<DesktopBrowserNodeStatus>("off");
  const nodeId = signal<string | undefined>(undefined);
  const browserVersion = signal<string | undefined>(undefined);
  const diagnostics = signal<readonly BrowserDiagnostic[]>([]);
  const error = signal("");
  const revision = signal(0);

  let disposed = false;
  let sessionSeq = 0;
  let activeChild: ChildProcess | undefined;
  let activeNodeId: string | undefined;
  let offCommandEvent: (() => void) | undefined;
  let offTargetSub: (() => void) | undefined;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let hydrated = false;

  const canEnable = () => canRun && host.can("browserHost.register");

  function persist(next: DesktopBrowserNodeConfig) {
    config.set(next);
    void saveStored(JSON.stringify(next));
  }

  function clearStartupTimer() {
    if (startupTimer !== undefined) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
    }
  }

  function stopSession(notifyUnregister: boolean, immediateKill = false) {
    sessionSeq += 1;
    clearStartupTimer();
    const unregId = activeNodeId;
    activeNodeId = undefined;
    nodeId.set(undefined);
    browserVersion.set(undefined);

    offCommandEvent?.();
    offCommandEvent = undefined;
    offTargetSub?.();
    offTargetSub = undefined;

    if (
      notifyUnregister &&
      unregId &&
      untracked(() => host.state().status === "open") &&
      untracked(() => host.can("browserHost.unregister"))
    ) {
      void host
        .call("browserHost", "unregister", {
          nodeId: unregId,
          reason: "user_disabled",
        })
        .catch(() => {});
    }

    const child = activeChild;
    activeChild = undefined;
    if (child) {
      try {
        child.write(`${JSON.stringify({ type: "shutdown" })}\n`);
        child.end();
      } catch {
        // Pipe may already be closed.
      }
      if (immediateKill) {
        try {
          child.kill();
        } catch {
          // Ignore already exited child.
        }
      } else {
        const killTimer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // Ignore already exited child.
          }
        }, SHUTDOWN_KILL_GRACE_MS);
        child.on("exit", () => clearTimeout(killTimer));
      }
    }
  }

  function startSession(cfg: DesktopBrowserNodeConfig) {
    stopSession(true);
    const mine = ++sessionSeq;
    error.set("");
    diagnostics.set([]);

    const baseCmd = resolveCommand();
    if (!baseCmd) {
      status.set("error");
      error.set(uiText("desktopBrowserAgentMissing"));
      return;
    }

    const args = [
      ...baseCmd.args,
      "--mode",
      cfg.mode,
      ...(cfg.mode === "attach"
        ? ["--attach-port", String(cfg.attachPort)]
        : []),
      ...(cfg.label ? ["--label", cfg.label] : []),
    ];

    status.set("starting");
    let child: ChildProcess;
    try {
      child = spawnProc(baseCmd.command, args, {
        stdin: "pipe",
        lines: true,
      });
    } catch (cause) {
      logProblem(cause);
      status.set("error");
      error.set(
        cause instanceof Error ? cause.message : uiText("desktopBrowserFailed"),
      );
      return;
    }

    activeChild = child;
    let stderrTail = "";
    startupTimer = setTimeout(() => {
      if (disposed || mine !== sessionSeq) return;
      stopSession(false);
      status.set("error");
      error.set(stderrTail || uiText("desktopBrowserStartTimeout"));
    }, STARTUP_TIMEOUT_MS);

    child.on("stderr", (line) => {
      const trimmed = line.trim();
      if (trimmed) stderrTail = trimmed.slice(0, 200);
    });

    child.on("exit", (res) => {
      if (disposed || mine !== sessionSeq) return;
      const wasActive = activeChild === child;
      if (!wasActive) return;
      stopSession(true);
      status.set("error");
      error.set(
        stderrTail ||
          res.error ||
          uiText("desktopBrowserCompanionExited", {
            code: res.code ?? res.signal ?? "?",
          }),
      );
    });

    child.on("stdout", (line) => {
      if (disposed || mine !== sessionSeq) return;
      const frame = parseCompanionFrame(line);
      if (!frame) return;

      if (frame.type === "fatal") {
        stopSession(false);
        status.set("error");
        error.set(frame.message);
        return;
      }

      if (frame.type === "ready") {
        clearStartupTimer();
        const reg: BrowserHostArgs["register"] = {
          ...frame.registration,
          ...(cfg.label ? { label: cfg.label } : {}),
        };
        diagnostics.set(reg.diagnostics ?? []);
        browserVersion.set(reg.browserVersion);
        void host
          .call("browserHost", "register", reg)
          .then((registered) => {
            if (disposed || mine !== sessionSeq) {
              if (
                untracked(() => host.state().status === "open") &&
                untracked(() => host.can("browserHost.unregister"))
              ) {
                void host
                  .call("browserHost", "unregister", {
                    nodeId: registered.nodeId,
                    reason: "superseded",
                  })
                  .catch(() => {});
              }
              return;
            }
            activeNodeId = registered.nodeId;
            nodeId.set(registered.nodeId);
            offCommandEvent = host.onEvent(
              registered.commandTarget,
              (wireEvent) => {
                if (
                  disposed ||
                  mine !== sessionSeq ||
                  wireEvent.name !== BROWSER_HOST_COMMAND_EVENT_NAME ||
                  !isHostCommandEvent(wireEvent.data)
                ) {
                  return;
                }
                try {
                  child.write(
                    `${JSON.stringify({
                      type: "command",
                      commandId: wireEvent.data.commandId,
                      command: wireEvent.data.command,
                    })}\n`,
                  );
                } catch {
                  // Companion process exited; exit handler will surface error.
                }
              },
            );
            const wire = untracked(host.subscriptionWire);
            if (wire) {
              offTargetSub = wire.subscribe(registered.commandTarget);
            }
            status.set("registered");
          })
          .catch((cause) => {
            if (disposed || mine !== sessionSeq) return;
            logProblem(cause);
            stopSession(false);
            status.set("error");
            error.set(problemText(cause));
          });
        return;
      }

      const currentNodeId = activeNodeId;
      if (!currentNodeId) return;

      if (frame.type === "result") {
        const reply: BrowserHostArgs["reply"] = frame.ok
          ? {
              kind: "result",
              nodeId: currentNodeId,
              commandId: frame.commandId,
              ok: true,
              result: frame.result,
            }
          : {
              kind: "result",
              nodeId: currentNodeId,
              commandId: frame.commandId,
              ok: false,
              error: frame.error,
            };
        void host.call("browserHost", "reply", reply).catch(() => {});
        return;
      }

      if (frame.type === "event") {
        void host
          .call("browserHost", "reply", {
            kind: "event",
            nodeId: currentNodeId,
            event: frame.event,
          })
          .catch(() => {});
      }
    });
  }

  // Hydrate persisted preference once; remains OFF unless user previously opted in.
  if (canRun) {
    void loadStored()
      .then((raw) => {
        if (disposed || hydrated) return;
        hydrated = true;
        config.set(parseDesktopBrowserNodeConfig(raw));
      })
      .catch(() => {
        hydrated = true;
      });
  }

  // Synchronize companion & host registration with explicit toggle, host status, wire epoch, and config.
  effect(() => {
    const cfg = config();
    const online = host.state().status === "open";
    const supported = canEnable();
    // Subscribe to wire instance changes so reconnects re-register cleanly.
    const wire = host.subscriptionWire();
    void revision();

    if (!canRun || !cfg.enabled) {
      untracked(() => {
        stopSession(true);
        status.set("off");
        error.set("");
        diagnostics.set([]);
      });
      return;
    }
    if (!online || !supported || !wire) {
      untracked(() => {
        stopSession(false);
        status.set("off");
      });
      return;
    }
    untracked(() => startSession(cfg));
  });

  cleanup(() => {
    disposed = true;
    stopSession(true, true);
  });

  return {
    canRun,
    canEnable,
    config: () => config(),
    enabled: () => config().enabled,
    mode: () => config().mode,
    attachPort: () => config().attachPort,
    label: () => config().label,
    status: () => status(),
    nodeId: () => nodeId(),
    browserVersion: () => browserVersion(),
    diagnostics: () => diagnostics(),
    error: () => error(),
    setEnabled(enabled: boolean) {
      hydrated = true;
      persist({ ...untracked(config), enabled });
    },
    updateConfig(
      patch: Partial<
        Pick<DesktopBrowserNodeConfig, "mode" | "attachPort" | "label">
      >,
    ) {
      hydrated = true;
      const prev = untracked(config);
      const nextPort =
        patch.attachPort !== undefined && isValidLoopbackPort(patch.attachPort)
          ? patch.attachPort
          : prev.attachPort;
      const nextLabel =
        patch.label !== undefined
          ? patch.label.trim().slice(0, 64)
          : prev.label;
      persist({
        enabled: prev.enabled,
        mode: patch.mode ?? prev.mode,
        attachPort: nextPort,
        label: nextLabel,
      });
    },
    restart() {
      revision.update((n) => n + 1);
    },
  };
}

export type BrowserHostBridgeController = ReturnType<
  typeof createBrowserHostBridge
>;

export const BrowserHostBridge = context<
  BrowserHostBridgeController | undefined
>(undefined);

export function useBrowserHostBridge():
  | BrowserHostBridgeController
  | undefined {
  return BrowserHostBridge();
}
