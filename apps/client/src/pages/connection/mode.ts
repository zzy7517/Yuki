import type { ConnectionFailure } from "./diagnostics";
import { localHostDetail, LocalHostError } from "./local-host";

export type ConnectionMode = "desktop-local" | "mobile-pair" | "web";

export function connectionMode(os: string): ConnectionMode {
  if (os === "web") {
    return "web";
  }
  return ["macos", "linux", "windows"].includes(os)
    ? "desktop-local"
    : "mobile-pair";
}

export interface LocalHostFailure {
  kind: Extract<ConnectionFailure, "local" | "offline" | "checksum">;
  detail: string;
}

/** Keep the failure category and the diagnostic from the same launch attempt. */
export function localHostFailure(cause: unknown): LocalHostFailure {
  const kind = cause instanceof LocalHostError ? cause.kind : "start";
  const detail = localHostDetail(cause);
  if (kind === "checksum") {
    return { kind, detail };
  }
  if (kind === "offline" || kind === "interrupted") {
    return { kind: "offline", detail };
  }
  return { kind: "local", detail };
}

export interface LoadingSkeletonState {
  userConnecting: boolean;
  startingLocal: boolean;
  resolvingOffer: boolean;
  hasLocalStartFailure: boolean;
  hasAddress: boolean;
  failures: number;
  hasConnected: boolean;
}

/**
 * Whether the app should hold the workspace skeleton before showing the connection screen.
 * Keeps desktop auto-start, deep-link pairing, mobile resume, and web load from
 * flashing an intermediate connection page.
 */
export function shouldShowLoadingSkeleton(
  state: LoadingSkeletonState,
): boolean {
  if (state.hasConnected) {
    return false;
  }
  if (state.startingLocal || state.resolvingOffer) {
    return true;
  }
  if (state.hasLocalStartFailure || state.userConnecting) {
    return false;
  }
  return state.hasAddress && state.failures === 0;
}
