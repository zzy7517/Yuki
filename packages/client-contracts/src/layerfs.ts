/** An existing or newly started installation chat, a missing agent choice, or a status change. */
export type LayerChatResult =
  | { kind: "chat"; conversationId: string; created: boolean }
  | { kind: "agent" }
  | { kind: "changed" };

/** Per execution machine. Only future workspace allocation follows this setting. */
export type LayerAction = "status" | "install" | "disable";
export type LayerStatus =
  | "automatic"
  | "enabled"
  | "disabled"
  | "available"
  | "installable"
  | "installing"
  | "unsupported"
  | "needsFuse"
  | "noPackage"
  | "locked"
  | "verifyFailed"
  | "checksumFailed"
  | "downloadFailed"
  | "offline"
  | "upgrade"
  | "failed";

/** Read-only checks on the Worker machine. The client owns all copyable commands. */
export interface LayerChecks {
  system: string;
  manager?: "apt" | "dnf";
  block?: "platform" | "user" | "disk";
  device?: boolean;
  helper?: "ready" | "permissions" | "missing";
}
/** Supported per-daemon workspace mount capacity bounds for LayerFS v2. */
export const LAYERFS_MIN_WORKSPACES = 1;
export const LAYERFS_MAX_WORKSPACES = 256;
export const LAYERFS_DEFAULT_WORKSPACES = 16;

/** Live host-sandbox LayerFS mount slot usage and limit on one machine. */
export interface LayerMountSlots {
  mountedCount: number;
  maxWorkspaces: number;
  daemonRunning: boolean;
}

/** Result of updating a machine's LayerFS max workspaces limit. */
export type LayerUpdateLimitResult =
  | {
      ok: true;
      maxWorkspaces: number;
      slots?: LayerMountSlots;
    }
  | {
      ok: false;
      reason:
        | "invalid"
        | "inUse"
        | "unavailable"
        | "offline"
        | "upgrade"
        | "failed";
      detail?: string;
      slots?: LayerMountSlots;
    };

/** Allocated SQLite file blocks on one machine, across all its projects. */
export interface LayerStorage {
  sharedBytes: number;
  overlays?: { count: number; bytes: number };
}
export interface LayerGuide {
  status: LayerStatus;
  checks?: LayerChecks & {
    installed: boolean;
    storage?: LayerStorage;
    slots?: LayerMountSlots;
  };
  installDir?: string;
  buildDir?: string;
}
