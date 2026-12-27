/*
 * Thin bridge connecting `SshHosts` connectivity lifecycle into `TaskBrowsers`
 * (`BrowserNodeRegistry`).
 *
 * Preserves:
 * - Backward-compatible `daemonSupportsBrowser(hello)` capability gate;
 * - Exact `RemoteRefusal` -> `Refusal` error-code translation;
 * - Per-method RPC timeouts (including `wait.timeoutMs` headroom and navigation timeouts);
 * - Automatic connect / reconnect / rename / disconnect reconciliation via `hosts.onChange`;
 * - Alias extraction (`view.name`, `record.label`, `record.configHost`, `record.host`, e.g.
 *   `"MacBook-Pro-96"`);
 * - Forwarding of all remote browser notifications (`browser.frame`, `browser.state`,
 *   `browser.selectPopup`, `browser.download`, `browser.closed`, `browser.opened`).
 */
import {
  BROWSER_MAX_WAIT_TIMEOUT_MS,
  type BrowserCommand,
  type MachineView,
} from "@yuki/client-contracts";
import {
  BROWSER_OPENED_NOTIFICATION,
  ErrorCode,
  type BrowserMethodName,
  type ExtendedDaemonNotificationName,
  type Hello,
  type ParamsOf,
  type ReplyOf,
} from "@yuki/remote-protocol";
import type { SshBrowserRpcClient } from "../tasks/browser-nodes";
import { Refusal } from "@yuki/host-core/wire";
import type { SshHostRecord } from "./record";
import { RemoteRefusal } from "./remote";

export const SSH_BROWSER_NODE_PREFIX = "ssh:";

export const REQUIRED_REMOTE_BROWSER_CAPABILITIES = [
  "browser.probe",
  "browser.open",
  "browser.close",
  "browser.command",
  "browser.streamAttach",
  "browser.streamDetach",
  "browser.streamAck",
] as const;

const PROBE_RPC_TIMEOUT_MS = 10_000;
const OPEN_RPC_TIMEOUT_MS = 35_000;
const NAVIGATE_RPC_TIMEOUT_MS = 35_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 20_000;
const STREAM_RPC_TIMEOUT_MS = 15_000;

export interface SshBrowserProgram {
  readonly hello: Hello;
  request<M extends BrowserMethodName>(
    method: M,
    params: ParamsOf<M>,
    timeoutMs?: number,
  ): Promise<ReplyOf<M>>;
}

/** Minimal slice of `SshHosts` needed to bridge SSH browser nodes into `BrowserNodeRegistry`. */
export interface SshBrowserHostsPort {
  list(): readonly SshHostRecord[];
  byMachine(machineId: string): SshHostRecord | undefined;
  machineView(
    record: SshHostRecord,
  ): Pick<MachineView, "id" | "name" | "status" | "platform">;
  program(machineId: string): SshBrowserProgram | null;
  watch(
    machineId: string,
    handler: (method: string, params: Record<string, unknown>) => void,
  ): () => void;
  onChange(handler: (machineId: string) => void): () => void;
}

export function sshBrowserNodeId(machineId: string): string {
  return `${SSH_BROWSER_NODE_PREFIX}${machineId}`;
}

export function parseSshBrowserNodeId(nodeId: string): string | null {
  if (!nodeId.startsWith(SSH_BROWSER_NODE_PREFIX)) {
    return null;
  }
  const machineId = nodeId.slice(SSH_BROWSER_NODE_PREFIX.length).trim();
  return machineId.length > 0 ? machineId : null;
}

export function daemonSupportsBrowser(
  hello: Pick<Hello, "capabilities">,
): boolean {
  const caps = new Set(hello.capabilities);
  for (const required of REQUIRED_REMOTE_BROWSER_CAPABILITIES) {
    if (!caps.has(required)) {
      return false;
    }
  }
  return true;
}

function isDaemonBrowserNotification(
  method: string,
): method is ExtendedDaemonNotificationName {
  return (
    method === "browser.frame" ||
    method === "browser.state" ||
    method === "browser.selectPopup" ||
    method === "browser.download" ||
    method === "browser.closed" ||
    method === BROWSER_OPENED_NOTIFICATION
  );
}

function timeoutForCommand(command: BrowserCommand): number {
  switch (command.kind) {
    case "wait": {
      const requested = command.timeoutMs ?? BROWSER_MAX_WAIT_TIMEOUT_MS;
      const clamped = Math.max(
        1000,
        Math.min(BROWSER_MAX_WAIT_TIMEOUT_MS, requested),
      );
      return clamped + 10_000;
    }
    case "navigate":
    case "reload":
    case "back":
    case "forward":
      return NAVIGATE_RPC_TIMEOUT_MS;
    case "stop":
    case "snapshot":
    case "screenshot":
    case "console":
    case "network":
    case "click":
    case "fill":
    case "type":
    case "press":
    case "select":
    case "scroll":
    case "upload":
    case "evaluate":
    case "input":
    case "control":
    case "setViewport":
    case "readDownload":
    case "discardDownload":
      return DEFAULT_COMMAND_TIMEOUT_MS;
    default: {
      const unreachable: never = command;
      return unreachable;
    }
  }
}

export function timeoutForBrowserMethod<M extends BrowserMethodName>(
  method: M,
  params: ParamsOf<M>,
  override?: number,
): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return override;
  }
  switch (method) {
    case "browser.probe":
      return PROBE_RPC_TIMEOUT_MS;
    case "browser.open":
      return OPEN_RPC_TIMEOUT_MS;
    case "browser.command": {
      if ("command" in params) {
        return timeoutForCommand(params.command);
      }
      return DEFAULT_COMMAND_TIMEOUT_MS;
    }
    case "browser.close":
    case "browser.streamAttach":
    case "browser.streamDetach":
    case "browser.streamAck":
      return STREAM_RPC_TIMEOUT_MS;
    default: {
      const unreachable: never = method;
      return unreachable;
    }
  }
}

export function translateRemoteBrowserError(
  error: unknown,
  machineId: string,
): Refusal {
  if (error instanceof Refusal && !(error instanceof RemoteRefusal)) {
    return error;
  }
  if (error instanceof RemoteRefusal) {
    const detail = error.message.slice(0, 500);
    if (error.remoteCode === -1) {
      return new Refusal(
        "machine_offline",
        "the connection to that SSH browser node went before it answered",
        { machineId, detail },
      );
    }
    switch (error.remoteCode) {
      case ErrorCode.unknown_browser:
        return new Refusal("unknown_browser", error.message, {
          machineId,
          detail,
        });
      case ErrorCode.browser_unavailable:
        return new Refusal("browser_unavailable", error.message, {
          machineId,
          detail,
        });
      case ErrorCode.browser_policy_denied:
        return new Refusal("browser_policy_denied", error.message, {
          machineId,
          detail,
        });
      case ErrorCode.browser_control_conflict:
        return new Refusal("browser_control_conflict", error.message, {
          machineId,
          detail,
        });
      case ErrorCode.browser_limit_reached:
        return new Refusal("browser_limit_reached", error.message, {
          machineId,
          detail,
        });
      case ErrorCode.browser_timeout:
        return new Refusal("browser_timeout", error.message, {
          machineId,
          detail,
        });
      case ErrorCode.bad_request:
        return new Refusal("bad_request", error.message, {
          machineId,
          detail,
        });
      default:
        return new Refusal("runtime_error", error.message, {
          machineId,
          detail,
        });
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return new Refusal("runtime_error", message, {
    machineId,
    detail: message.slice(0, 500),
  });
}

interface AttachedSshNodeEntry {
  readonly program: SshBrowserProgram;
  readonly names: { label: string; aliases: string[] };
  readonly unregister: () => void;
}

function sshHostAliasesOf(record: SshHostRecord, viewName: string): string[] {
  const out: string[] = [];
  for (const candidate of [
    viewName,
    record.label,
    record.configHost ?? "",
    record.host,
  ]) {
    const trimmed = candidate.trim();
    if (trimmed.length > 0 && !out.includes(trimmed)) {
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Bridge `SshHosts` connectivity lifecycle into `TaskBrowsers` (`BrowserNodeRegistry`).
 * Reconciles every existing SSH host immediately and keeps registrations synchronized on
 * connect, reconnect/upgrade, rename, and disconnect.
 */
export function attachSshBrowserNodes(
  hosts: SshBrowserHostsPort,
  target: {
    registerSshNode(client: SshBrowserRpcClient): () => void;
  },
): () => void {
  const attached = new Map<string, AttachedSshNodeEntry>();
  let disposed = false;

  const detachMachine = (machineId: string): void => {
    const existing = attached.get(machineId);
    if (existing === undefined) {
      return;
    }
    attached.delete(machineId);
    existing.unregister();
  };

  const reconcile = (machineId: string): void => {
    if (disposed) {
      return;
    }
    const record = hosts.byMachine(machineId);
    const program = hosts.program(machineId);
    if (
      record === undefined ||
      program === null ||
      !daemonSupportsBrowser(program.hello)
    ) {
      detachMachine(machineId);
      return;
    }

    const view = hosts.machineView(record);
    const label = view.name;
    const aliases = sshHostAliasesOf(record, label);
    const existing = attached.get(machineId);
    if (existing?.program === program) {
      existing.names.label = label;
      existing.names.aliases = aliases;
      return;
    }
    if (existing !== undefined) {
      detachMachine(machineId);
    }

    const names = { label, aliases };
    const rpcClient: SshBrowserRpcClient = {
      machineId,
      get label() {
        return names.label;
      },
      get aliases() {
        return names.aliases;
      },
      platform: program.hello.platform,
      arch: program.hello.arch,
      isOnline: (): boolean =>
        !disposed && hosts.program(machineId) === program,
      async request<M extends BrowserMethodName>(
        method: M,
        params: ParamsOf<M>,
        timeoutMs?: number,
      ): Promise<ReplyOf<M>> {
        if (disposed || hosts.program(machineId) !== program) {
          throw new Refusal(
            "browser_unavailable",
            `SSH browser node "${names.label}" is offline`,
            { machineId },
          );
        }
        try {
          return await program.request(
            method,
            params,
            timeoutForBrowserMethod(method, params, timeoutMs),
          );
        } catch (error: unknown) {
          throw translateRemoteBrowserError(error, machineId);
        }
      },
      onNotification(handler): () => void {
        return hosts.watch(machineId, (method, params) => {
          if (disposed || hosts.program(machineId) !== program) {
            return;
          }
          if (isDaemonBrowserNotification(method)) {
            handler(method, params);
          }
        });
      },
    };

    const unregister = target.registerSshNode(rpcClient);
    attached.set(machineId, {
      program,
      names,
      unregister,
    });
  };

  for (const record of hosts.list()) {
    reconcile(record.machineId);
  }
  const offChange = hosts.onChange((machineId) => {
    reconcile(machineId);
  });

  return (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    offChange();
    for (const machineId of attached.keys()) {
      detachMachine(machineId);
    }
  };
}
