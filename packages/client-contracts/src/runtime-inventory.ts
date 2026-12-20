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

/** A task reported by the runtime itself, independent of host-created subagents. */
export interface NativeChildView {
  id: string;
  name: string;
  status: "pending" | "running" | "paused" | "completed" | "failed" | "stopped";
  background?: boolean;
  model?: string;
  output?: string;
  summary?: string;
}
