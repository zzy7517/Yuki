/** Descriptive metadata only. Tool schemas, credentials and configuration stay on the machine. */
export type InventoryKind = "commands" | "skills" | "mcpServers" | "tools";
export interface InventoryItem {
  name: string;
  description?: string;
  aliases?: readonly string[];
  argumentHint?: string;
  source?: string;
  path?: string;
  scope?: string;
  plugin?: string;
  enabled?: boolean;
  userInvocable?: boolean;
  disableModelInvocation?: boolean;
  status?: string;
  authStatus?: string;
  toolCount?: number;
  mcpServerId?: string;
  active?: boolean;
  loaded?: boolean;
}
export type RuntimeList =
  | {
      kind: "ok";
      view: string;
      observedAt: string;
      partial: boolean;
      items: InventoryItem[];
    }
  | { kind: "unsupported" | "unavailable"; code: string };
export interface SlashList {
  commands: {
    name: string;
    description?: string;
    argumentHint?: string;
    uncertain?: boolean;
  }[];
  status?: "ok" | "partial" | "unavailable" | "unsupported";
}

/** Maximum payload size of a single remote-daemon frame (`apps/remote` `MAX_FRAME`). */
export const REMOTE_MAX_FRAME_BYTES = 4 * 1024 * 1024;

/** Exact base64 character length for a payload of `bytes` raw bytes. */
export function base64EncodedLength(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

// Leaves room for the RPC envelope after base64 encoding in `REMOTE_MAX_FRAME_BYTES`.
export const MAX_DICTATION_BYTES = 2_950_000;
export type SpeechLocation = "cloud" | "host-local" | "unknown";
export type DictationInput =
  | { kind: "sources" }
  | { kind: "transcribe"; location: SpeechLocation; id: string; data: string };
export type DictationReply =
  | {
      kind: "ok";
      sources: readonly {
        id: string;
        location: SpeechLocation;
        displayName: string;
        state: string;
      }[];
      maxAudioBytes: number;
      maxDurationSeconds: number;
    }
  | { kind: "ok"; text: string }
  | { kind: "unsupported"; reason: string }
  | { kind: "unavailable"; code: string };

/** A transient OAR subagent owned by a live chat session. */
export interface ChildView {
  id: string;
  runtime: string;
  task: string;
  state: "opening" | "running" | "idle" | "closed";
  report?: { turn: number; text: string; outcome: string; shared: boolean };
}

/** How much detail a runtime reports for a native subagent. */
export type NativeChildCapability = "live_stream" | "summary_only";

/** Why a native subagent's captured public timeline is incomplete. */
export type NativeChildTruncationReason =
  | "prefix_evicted"
  | "session_gap"
  | "step_limit"
  | "size_limit";

/** A task reported by the runtime itself, independent of host-created subagents. */
export interface NativeChildView {
  id: string;
  name: string;
  status: "pending" | "running" | "paused" | "completed" | "failed" | "stopped";
  background?: boolean;
  model?: string;
  output?: string;
  summary?: string;
  /** Owning parent native child key when this subagent is nested under another child. */
  parentId?: string;
  /** Nesting depth (0 for direct children of the root session). */
  depth?: number;
  /** Whether the runtime streams live text/tool events or only start/summary metadata. */
  capability?: NativeChildCapability;
  /** True when the runtime does not forward child turn completion (e.g. Mistral Vibe ACP). */
  noTerminalEvent?: boolean;
  /** Runtime id that reported this native child. */
  runtime?: string;
  /** Number of execution rounds accumulated under this stable child key. */
  rounds?: number;
  /** Number of captured public steps available via `sessions.nativeChildDetail`. */
  stepCount?: number;
  /** True when earlier records or excess output were dropped/truncated. */
  truncated?: boolean;
  truncationReasons?: NativeChildTruncationReason[];
  startedAt?: number;
  updatedAt?: number;
}

/** One sanitized, bounded public step in a native subagent's timeline. */
export type NativeChildStep =
  | {
      seq: number;
      round: number;
      at: number;
      kind: "text";
      text: string;
      truncated?: boolean;
    }
  | {
      seq: number;
      round: number;
      at: number;
      kind: "tool";
      callId: string;
      name: string;
      input?: unknown;
      status: "running" | "completed" | "failed";
      output?: string;
      outputTruncated?: boolean;
      exitCode?: number | null;
    }
  | {
      seq: number;
      round: number;
      at: number;
      kind: "status";
      status: NativeChildView["status"];
      summary?: string;
      model?: string;
    };

/** Metadata section published on an on-demand native child detail stream target. */
export interface NativeChildDetailMeta {
  sessionId: string;
  childKey: string;
  child: NativeChildView;
  seq: number;
  live: boolean;
  truncated: boolean;
  truncationReasons: NativeChildTruncationReason[];
}

/** On-demand snapshot returned by `sessions.nativeChildDetail`. */
export interface NativeChildDetail extends NativeChildDetailMeta {
  steps: NativeChildStep[];
  /** Wire state target the client subscribes to for paced live updates while viewing. */
  streamTarget: string;
}
