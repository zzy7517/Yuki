import {
  type AgentArgs,
  type AgentResults,
  type AgentRuntime,
  type AgentRuntimeInfo,
  isAgentRuntime,
} from "@yuki/client-contracts";
import type { useHost } from "../../../services/host";
import { runtimeName } from "../../../services/machine-refusal";

/** Whether a runtime is installed on its machine (excludes `status === "missing"`). */
export function isInstalledRuntime(
  runtime: Pick<AgentRuntimeInfo, "status">,
): boolean {
  return runtime.status !== "missing";
}

/** Whether a runtime ID names a custom `acp.<slug>` runtime. */
export function isCustomAcpId(value: string): value is `acp.${string}` {
  return /^acp\.[a-z0-9][a-z0-9-]*$/u.test(value);
}

/** Whether a runtime row represents a custom ACP command. */
export function isCustomAcpRuntime(
  runtime: Pick<AgentRuntimeInfo, "id" | "transport">,
): boolean {
  return runtime.transport === "custom-acp" || runtime.id.startsWith("acp.");
}

/** Why a runtime cannot be picked, in a few words. */
export type RuntimeReason =
  | "unauthenticated"
  | "local_cli_unapproved"
  | "invalid_cli_path"
  | "unsupported_runtime"
  | "missing_bundle"
  | "installing"
  | "missing"
  | "timeout"
  | "failed";

/**
 * Why a runtime cannot be picked, or undefined when it can. Machine-readable
 * `errorCode` takes priority over message heuristics.
 */
export function runtimeReason(
  runtime: AgentRuntimeInfo,
): RuntimeReason | undefined {
  if (runtime.status === "available") {
    return undefined;
  }
  switch (runtime.errorCode) {
    case "local_cli_unapproved":
      return "local_cli_unapproved";
    case "invalid_cli_path":
      return "invalid_cli_path";
    case "unsupported_runtime":
      return "unsupported_runtime";
    case "missing_bundle":
      return "missing_bundle";
    case "installing":
      return "installing";
    case "probe_timeout":
      return "timeout";
    case undefined:
      break;
    default:
      break;
  }
  if (runtime.status === "unauthenticated") {
    return "unauthenticated";
  }
  if (runtime.status === "missing") {
    return "missing";
  }
  return /timed? ?out/iu.test(runtime.detail ?? "") ? "timeout" : "failed";
}

/** The short reason as the picker and the Runtimes section say it. */
export const reasonText = {
  unauthenticated: "runtimeNotSignedIn",
  local_cli_unapproved: "runtimeLocalCliDetected",
  invalid_cli_path: "runtimeInvalidCliPath",
  missing_bundle: "runtimeMissingBundle",
  unsupported_runtime: "runtimeUnsupported",
  installing: "runtimeInstalling",
  missing: "runtimeNotInstalled",
  timeout: "runtimeProbeTimedOut",
  failed: "runtimeProbeFailed",
} as const satisfies Record<RuntimeReason, string>;

/** Whether a status represents a hard failure (renders `StatusDot failed`). */
export function isFailedReason(reason: RuntimeReason | undefined): boolean {
  return (
    reason === "timeout" ||
    reason === "failed" ||
    reason === "invalid_cli_path" ||
    reason === "missing_bundle"
  );
}

/** Semantic status color matching DESIGN §3 & §9. */
export function reasonTone(
  reason: RuntimeReason | undefined,
): "red" | "green" | "warning" | "blue" {
  if (reason === undefined) {
    return "green";
  }
  if (reason === "installing") {
    return "blue";
  }
  if (isFailedReason(reason)) {
    return "red";
  }
  return "warning";
}

/** Terminal fallback command when a host does not declare `agents.runtimeAdmin`. */
export const LOGIN_COMMANDS: Partial<Record<string, string>> = {
  claude: "claude",
  codex: "codex login",
  antigravity: "agy acp --login",
  grok: "grok login",
  cursor: "cursor-agent login",
  vibe: "vibe --setup",
  kimi: "kimi acp --login",
};

/**
 * Past a runtime's own 30s: a client that gave up with it would call the whole machine
 * unreachable, and "timed out" would never be said.
 */
export const RUNTIMES_TIMEOUT_MS = 70_000;

function runtimeCallOptions(
  host: ReturnType<typeof useHost>,
  machineId: string | null | undefined,
): { timeoutMs: number; blocksHeartbeat: boolean } {
  return {
    timeoutMs: RUNTIMES_TIMEOUT_MS,
    blocksHeartbeat: Boolean(machineId) && machineId !== host.primaryId(),
  };
}

/**
 * A machine's runtimes (`machineId` undefined or null is the primary). `fresh` asks them again
 * past the host's cache, which keeps a failed answer as long as a good one.
 */
export async function askRuntimes(
  host: ReturnType<typeof useHost>,
  machineId: string | null | undefined,
  fresh = false,
): Promise<AgentRuntimeInfo[]> {
  const result = await host.call<AgentResults["runtimes"]>(
    "agents",
    "runtimes",
    {
      ...(fresh ? { fresh: true } : {}),
      ...(machineId !== undefined && machineId !== null && machineId !== ""
        ? { machineId }
        : {}),
    },
    runtimeCallOptions(host, machineId),
  );
  return result.runtimes;
}

/**
 * One runtime, including its models. A form asks the runtime it is showing and
 * does not wait for the others on the machine.
 */
export async function askRuntime(
  host: ReturnType<typeof useHost>,
  machineId: string | null | undefined,
  runtime: AgentRuntime,
  fresh = false,
): Promise<AgentRuntimeInfo> {
  const result = await host.call<AgentResults["runtimes"]>(
    "agents",
    "runtimes",
    {
      runtime,
      ...(fresh ? { fresh: true } : {}),
      ...(machineId !== undefined && machineId !== null && machineId !== ""
        ? { machineId }
        : {}),
    },
    runtimeCallOptions(host, machineId),
  );
  const info = result.runtimes.find((item) => item.id === runtime);
  if (info !== undefined) {
    return info;
  }
  return {
    id: runtime,
    label: runtimeName(runtime),
    status: "missing",
    models: [],
  };
}

/** The ids a machine can draw, without listing any runtime's models. */
export async function askRuntimeIds(
  host: ReturnType<typeof useHost>,
  machineId: string | null | undefined,
): Promise<readonly AgentRuntime[]> {
  const result = await host.call<AgentResults["runtimes"]>(
    "agents",
    "runtimes",
    {
      ids: true,
      ...(machineId !== undefined && machineId !== null && machineId !== ""
        ? { machineId }
        : {}),
    },
    runtimeCallOptions(host, machineId),
  );
  return (result.ids ?? []).filter((id): id is AgentRuntime =>
    isAgentRuntime(id),
  );
}

/** Persist or live-test a runtime configuration override or custom ACP entry. */
export async function callConfigureRuntime(
  host: ReturnType<typeof useHost>,
  args: AgentArgs["configureRuntime"],
): Promise<AgentResults["configureRuntime"]> {
  const result = await host.call<AgentResults["configureRuntime"]>(
    "agents",
    "configureRuntime",
    args,
    runtimeCallOptions(host, args.machineId),
  );
  return result;
}

/** Parse space/quote-delimited CLI arguments into argv tokens. */
export function parseCommandArgs(raw: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined = undefined;
  let escaped = false;
  let started = false;
  for (const ch of raw) {
    if (escaped) {
      // Preserve path separators, including the leading pair of a UNC path.
      if (!/[\s"'\\]/u.test(ch) || (ch === "\\" && current === "")) {
        current += "\\";
      }
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      started = true;
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (started || current.length > 0) {
        started = false;
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (quote !== undefined || escaped) {
    return undefined;
  }
  if (started || current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/** Format argv tokens for display/editing in a single text field. */
export function formatCommandArgs(args: readonly string[] | undefined): string {
  if (args === undefined || args.length === 0) {
    return "";
  }
  return args
    .map((arg) =>
      arg === "" || /[\s"'\\]/u.test(arg)
        ? `'${arg.replaceAll("'", String.raw`'\''`)}'`
        : arg,
    )
    .join(" ");
}
