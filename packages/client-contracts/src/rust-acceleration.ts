/**
 * Optional Rust cross-worktree build acceleration powered by huacnlee/cargo,
 * managed in a private per-host directory without modifying ~/.cargo/bin or rustup.
 */

export const RUST_ACCELERATION_MODES = [
  "inherit",
  "enabled",
  "disabled",
] as const;

export type RustAccelerationMode = (typeof RUST_ACCELERATION_MODES)[number];

export interface RustInstalledVersion {
  readonly version: string;
  readonly sha256: string;
  readonly installedAt: number;
  readonly cargoVersion: string | null;
}

export interface RustToolchainInfo {
  readonly cargoPath: string | null;
  readonly cargoVersion: string | null;
  readonly rustcPath: string | null;
  readonly rustcVersion: string | null;
  readonly rustupPath: string | null;
  readonly rustupVersion: string | null;
}

export interface RustCacheUsage {
  readonly path: string;
  readonly exists: boolean;
  readonly totalBytes: number;
  readonly sharedDepsBytes: number;
  readonly projectsBytes: number;
  readonly projectCount: number;
}

/**
 * Facts reported directly by the execution machine (local host or SSH remote daemon).
 */
export interface RustHostProbe {
  readonly supported: boolean;
  readonly unsupportedReason: string | null;
  readonly platform: string;
  readonly arch: string;
  readonly libc: string | null;
  readonly targetTriple: string | null;
  readonly toolRoot: string;
  readonly installed: boolean;
  readonly activeVersion: string | null;
  readonly activeBinaryPath: string | null;
  readonly activeBinDir: string | null;
  readonly activeCargoVersion: string | null;
  readonly previousVersion: string | null;
  readonly installedVersions: readonly RustInstalledVersion[];
  readonly latestVersion: string | null;
  readonly updateAvailable: boolean;
  readonly checkedAt: number | null;
  readonly official: RustToolchainInfo;
  readonly cache: RustCacheUsage;
  /**
   * True when the machine's login shell reorders PATH so bare `cargo` resolves
   * to a different binary than the injected huacnlee/cargo binary.
   */
  readonly pathShadowed: boolean;
  readonly loginShellCargoPath: string | null;
}

export type RustHostEffectiveStatus =
  | "active"
  | "disabled"
  | "not_installed"
  | "offline"
  | "unsupported";

export interface RustHostStatusView {
  readonly machineId: string;
  readonly machineName: string;
  readonly online: boolean;
  readonly enabled: boolean;
  readonly effectiveStatus: RustHostEffectiveStatus;
  readonly probe: RustHostProbe | null;
  readonly error: string | null;
}

export type RustSessionActivationStatus =
  | "off"
  | "active"
  | "missing"
  | "runtime_unsupported";

export interface RustSessionActivation {
  readonly status: RustSessionActivationStatus;
  readonly version?: string | null;
  readonly binaryPath?: string | null;
  readonly pathShadowed?: boolean;
  readonly loginShellCargoPath?: string | null;
  readonly reason?: string | null;
}

export interface RustAccelerationSections {
  readonly hosts: Record<string, RustHostStatusView>;
}

export interface RustAccelerationArgs {
  readonly status: {
    readonly machineId?: string | null;
    readonly checkLatest?: boolean;
  };
  readonly setEnabled: {
    readonly machineId?: string | null;
    readonly enabled: boolean;
  };
  readonly install: {
    readonly machineId?: string | null;
    readonly version?: string;
  };
  readonly update: {
    readonly machineId?: string | null;
    readonly version?: string;
  };
  readonly rollback: {
    readonly machineId?: string | null;
    readonly version?: string;
  };
  readonly uninstall: {
    readonly machineId?: string | null;
    readonly removeCache?: boolean;
  };
}

export interface RustAccelerationResults {
  readonly status: { readonly host: RustHostStatusView };
  readonly setEnabled: { readonly host: RustHostStatusView };
  readonly install: { readonly host: RustHostStatusView };
  readonly update: {
    readonly host: RustHostStatusView;
    readonly changed: boolean;
  };
  readonly rollback: { readonly host: RustHostStatusView };
  readonly uninstall: { readonly host: RustHostStatusView };
}
