import type { NativeChildView } from "@yuki/client-contracts";
import type { LinearStatusKind } from "../components/status-dot";
import { uiText } from "../i18n";

const appearance = {
  running: {
    label: "centerSubagentStatusRunning",
    kind: "running",
    tone: "blue",
  },
  pending: {
    label: "centerSubagentStatusPending",
    kind: "queued",
    tone: "muted",
  },
  paused: {
    label: "centerSubagentStatusPaused",
    kind: "paused",
    tone: "muted",
  },
  completed: {
    label: "centerSubagentStatusCompleted",
    kind: "done",
    tone: "green",
  },
  failed: { label: "centerSubagentStatusFailed", kind: "failed", tone: "red" },
  stopped: {
    label: "centerSubagentStatusStopped",
    kind: "stopped",
    tone: "muted",
  },
} as const;

export function effectiveNativeChildStatus(
  child: Pick<NativeChildView, "status" | "noTerminalEvent">,
  parentRunning?: boolean,
  fallbackTerminal: "completed" | "stopped" = "completed",
): NativeChildView["status"] {
  if (
    child.status === "running" &&
    child.noTerminalEvent === true &&
    parentRunning === false
  ) {
    return fallbackTerminal;
  }
  return child.status;
}

export function nativeChildStatusLabel(
  status: NativeChildView["status"],
): string {
  return uiText(appearance[status].label);
}

export function nativeChildStatusKind(
  status: NativeChildView["status"],
): LinearStatusKind {
  return appearance[status].kind;
}

export function nativeChildStatusTone(
  status: NativeChildView["status"],
): "blue" | "green" | "red" | "muted" {
  return appearance[status].tone;
}
