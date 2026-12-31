import { isOneOf } from "@yuki/json";

/** Machine runtimes in the order offered by the client. */
export const AGENT_RUNTIMES = [
  "claude",
  "codex",
  "opencode",
  "pi",
  "antigravity",
  "grok",
  "qwen",
  "cursor",
  "vibe",
  "bottega",
  "codebuddy",
  "devin",
  "dsh",
  "factory",
  "kimi",
  "muse",
  "qoder",
] as const;
/** A standard runtime or an ACP agent the machine offers. */
export type AgentRuntime = (typeof AGENT_RUNTIMES)[number] | `acp.${string}`;

const ACP_RUNTIME = /^acp\.[a-z0-9][a-z0-9-]*$/u;

/** Whether a string names a runtime: a built-in one, or `acp.<slug>`. */
export function isAgentRuntime(value: string): value is AgentRuntime {
  return isOneOf(value, AGENT_RUNTIMES) || ACP_RUNTIME.test(value);
}

/** A model an external runtime can run, in its own names. */
export interface AgentRuntimeModel {
  /** What its `--model` takes; an agent stores it as `runtime:id`. */
  id: string;
  name: string;
  /** The one it runs when told none. */
  default: boolean;
  /**
   * Its reasoning-effort levels, in the runtime's spelling (`none` is its off switch); empty when
   * it has no effort setting for this model.
   */
  efforts: string[];
  /**
   * The runtime has an effort setting but could not say its levels this time (oar's
   * `effortUnavailableReason`): `efforts` is empty and means nothing. Older daemons never send it.
   */
  effortsUnknown?: boolean | undefined;
}

/** Transport mechanism used to connect to an agent runtime. */
export type AgentRuntimeTransport =
  | "bundled-lody-adapter"
  | "native-acp-direct"
  | "custom-acp";

/** How the runtime executable was resolved on the machine. */
export type AgentRuntimeSource =
  | "managed"
  | "explicit_path"
  | "local_existing"
  | "detected_local"
  | "custom_acp";

/** Machine-scoped connection configuration summary for an agent runtime. */
export interface AgentRuntimeConfigView {
  explicitCliPath?: string | null;
  detectedLocalPath?: string | null;
  reuseLocalCli?: boolean;
  autoInstall?: boolean;
  customAcpCommand?: string | null;
  customAcpArgs?: string[];
}

/** An external runtime, as a machine has it. */
export interface AgentRuntimeInfo {
  /** `claude`, `codex`, ... or `acp.<id>`. */
  id: AgentRuntime;
  label: string;
  /** The machine is still probing. A single-runtime read joins the existing probe. */
  modelsPending?: boolean;
  /** Installed and signed in; installed and not signed in; not installed; or asking failed. */
  status: "available" | "unauthenticated" | "missing" | "error";
  version?: string;
  detail?: string;
  /** Machine-readable diagnostic code (`"local_cli_unapproved"`, `"invalid_cli_path"`, `"missing_bundle"`, `"installing"`, `"probe_timeout"`, `"probe_failed"`). */
  errorCode?: string;
  /**
   * Whether a session on it can be a Leader's, by what the runtime declares here: the same word
   * as `AgentView.canLead`. Absent on an older host, and on a row that cannot run.
   */
  canLead?: boolean;
  transport?: AgentRuntimeTransport;
  source?: AgentRuntimeSource;
  config?: AgentRuntimeConfigView;
  models: AgentRuntimeModel[];
}

/**
 * Who a runtime is signed in as and how much of its plan is used, as the runtime itself reports
 * it. Read only: asking never signs it in or out. A part is absent when the runtime has no way to
 * say it (OpenCode and Pi have neither).
 */
export interface AgentRuntimeAccount {
  actions?: RuntimeAction[];
  lines?: { line: string; description: string }[];

  /** From the runtime's own status query, which may refresh its stored sign-in. */
  auth?:
    | {
        kind: "logged_in";
        email?: string;
        /** `max`, `pro`, ... */
        plan?: string;
        /** How it is signed in, in the runtime's words (`claude.ai`, `chatgpt`, `apiKey`, ...). */
        method?: string;
      }
    | { kind: "logged_out"; detail?: string }
    /** The query failed or could not tell. */
    | { kind: "unknown"; detail?: string };
  usage?:
    | {
        kind: "available";
        plan?: string;
        email?: string;
        rateLimited: boolean;
        resetsAvailable?: number;
        credits?: { available: boolean; unlimited?: boolean; balance?: string };
        windows: {
          label: string;
          /** From 0 to 1. */
          usedRatio: number;
          /** ISO 8601, when the runtime says. */
          resetsAt?: string;
        }[];
      }
    /** Signed out, or its sign-in cannot read usage: `reason` is the runtime's code. */
    | { kind: "reauth_required"; reason?: string }
    | { kind: "unsupported"; reason?: string }
    /** Asking failed. */
    | { kind: "error"; detail: string };
}

export type RuntimeAction =
  | "plan"
  | "install"
  | "check"
  | "upgrade"
  | "login"
  | "logout"
  | "providers";
export interface RuntimeAdminRequest {
  action: RuntimeAction | "account" | "poll" | "answer" | "cancel";
  line?: string;
  provider?: string;
  method?: "api_key" | "oauth";
  ticket?: string;
  promptId?: string;
  answer?: string;
  confirmed?: boolean;
}
export interface RuntimeProvider {
  id: string;
  name: string;
  configured?: boolean;
  methods: ("api_key" | "oauth")[];
  canLogout: boolean;
}
export interface RuntimeAdminPrompt {
  id: string;
  kind: "secret" | "manual_code" | "select" | "text";
  message: string;
  options?: { id: string; label: string }[];
}
export type RuntimeAdminResult =
  | { kind: "account"; account: AgentRuntimeAccount }
  | { kind: "plan"; steps: string[]; source: string; line?: string }
  | { kind: "update"; installed: string; latest: string; available: boolean }
  | { kind: "providers"; providers: RuntimeProvider[] }
  | {
      kind: "pending";
      ticket: string;
      url?: string;
      instructions?: string;
      code?: string;
      prompt?: RuntimeAdminPrompt;
    }
  | { kind: "done"; status: string }
  | { kind: "failed"; reason: string };
export interface RuntimeAdminArgs {
  runtime: string;
  machineId?: string;
  profileId?: string;
  request: RuntimeAdminRequest;
}
