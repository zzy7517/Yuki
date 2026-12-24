import type { ConnectionFailure } from "./diagnostics";
import { localHostDetail, LocalHostError } from "./local-host";

/**
 * How the client chooses its host:
 * - `desktop-local`: native desktop (macOS/Windows/Linux outside Flatpak) runs and connects
 *   directly to its bundled local host with no remote-host form.
 * - `mobile-pair`: native mobile (iOS/Android phone and tablet) pairs directly by scanning a QR
 *   code or pasting a `yuki://pair?v=2` link, with no manual host/token form.
 * - `remote`: Web fallback and Linux Flatpak sandbox, which cannot launch a local host or native
 *   camera scanner.
 */
export type ConnectionMode = "desktop-local" | "mobile-pair" | "remote";

export function connectionMode(options: {
  os: string;
  flatpak: boolean;
}): ConnectionMode {
  if (options.os === "web") return "remote";
  if (["macos", "linux", "windows"].includes(options.os)) {
    return options.flatpak ? "remote" : "desktop-local";
  }
  return "mobile-pair";
}

export interface LocalHostFailure {
  kind: Extract<ConnectionFailure, "local" | "offline" | "checksum">;
  detail: string;
}

/** Keep the failure category and the diagnostic from the same launch attempt. */
export function localHostFailure(cause: unknown): LocalHostFailure {
  const kind = cause instanceof LocalHostError ? cause.kind : "start";
  const detail = localHostDetail(cause);
  if (kind === "checksum") return { kind, detail };
  if (kind === "offline" || kind === "interrupted")
    return { kind: "offline", detail };
  return { kind: "local", detail };
}

export interface LoadingSkeletonState {
  mode: ConnectionMode;
  os: string;
  pageUrl: string | null | undefined;
  forcedConnect: boolean;
  userConnecting: boolean;
  startingLocal: boolean;
  resolvingOffer: boolean;
  hasLocalStartFailure: boolean;
  hasAddress: boolean;
  isRelay: boolean;
  addressOrigin: string | undefined;
  failures: number;
  hasConnected: boolean;
}

/**
 * Whether the app should hold the workspace skeleton before showing the connection screen.
 * Keeps desktop auto-start, deep-link pairing, mobile resume, and same-origin web load from
 * flashing an intermediate connection page.
 */
export function shouldShowLoadingSkeleton(
  state: LoadingSkeletonState,
): boolean {
  if (state.hasConnected) return false;
  if (state.mode === "desktop-local") {
    if (state.startingLocal) return true;
    return (
      !state.hasLocalStartFailure && state.hasAddress && state.failures === 0
    );
  }
  if (state.resolvingOffer) return true;
  if (state.os === "web") {
    if (!state.pageUrl) return false;
    try {
      return (
        !state.forcedConnect &&
        !state.userConnecting &&
        !state.isRelay &&
        state.addressOrigin === new URL(state.pageUrl).origin &&
        state.failures === 0
      );
    } catch {
      return false;
    }
  }
  if (state.mode === "mobile-pair") {
    return (
      !state.forcedConnect &&
      !state.userConnecting &&
      state.hasAddress &&
      state.failures === 0
    );
  }
  return false;
}
