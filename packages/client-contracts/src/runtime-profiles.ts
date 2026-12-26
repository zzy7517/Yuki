/**
 * Per-machine isolated account profiles for built-in coding runtimes.
 *
 * Shared metadata carries only opaque profile identifiers, labels, and the
 * read-only shared host assets toggle. Credentials and filesystem paths stay
 * strictly on the execution machine (`<dataDir>/agent-profiles/<runtime>/<id>/`
 * or `~/.yuki-remote/agent-profiles/<runtime>/<id>/`).
 */

/** Built-in runtimes that support isolated per-profile credential directories. */
export const ISOLATED_PROFILE_RUNTIMES = ["claude", "codex", "grok"] as const;
export type IsolatedProfileRuntime = (typeof ISOLATED_PROFILE_RUNTIMES)[number];

export function isIsolatedProfileRuntime(
  value: unknown,
): value is IsolatedProfileRuntime {
  return (
    typeof value === "string" &&
    (ISOLATED_PROFILE_RUNTIMES as readonly string[]).includes(value)
  );
}

/**
 * Built-in runtimes excluded from same-machine multi-account isolation per
 * vendor Terms of Service; they always use the machine's native login.
 */
export const MULTI_ACCOUNT_RESTRICTED_RUNTIMES = [
  "antigravity",
  "kimi",
] as const;
export type MultiAccountRestrictedRuntime =
  (typeof MULTI_ACCOUNT_RESTRICTED_RUNTIMES)[number];

export function isMultiAccountRestrictedRuntime(
  value: unknown,
): value is MultiAccountRestrictedRuntime {
  return (
    typeof value === "string" &&
    (MULTI_ACCOUNT_RESTRICTED_RUNTIMES as readonly string[]).includes(value)
  );
}

/** Maximum display length for an isolated account profile label. */
export const RUNTIME_PROFILE_MAX_LABEL = 64;

/** Credential cleanup status reported when removing an isolated profile. */
export type RuntimeProfileCleanupStatus = "cleared" | "unverified" | "failed";

/** Public metadata for one isolated account profile on one machine. */
export interface RuntimeProfileView {
  id: string;
  machineId: string;
  runtime: IsolatedProfileRuntime;
  label: string;
  /** Whether allowlisted read-only host skills and instruction files are synced into this profile. */
  sharedHostAssets: boolean;
  /**
   * Present only while a deletion is in flight or waiting for credential
   * cleanup retry (`"deleting"`, `"unverified"`, or `"failed"`). Active
   * profiles omit this field.
   */
  cleanupState?: "deleting" | "unverified" | "failed";
  createdAt: number;
  updatedAt: number;
}

export interface RuntimeProfileSections {
  list: RuntimeProfileView[];
}

export interface RuntimeProfileArgs {
  create: {
    machineId?: string | null;
    runtime: IsolatedProfileRuntime;
    label: string;
    sharedHostAssets?: boolean;
  };
  update: {
    profileId: string;
    label?: string;
    sharedHostAssets?: boolean;
  };
  delete: {
    profileId: string;
    /** Force-delete metadata and local directory even if native logout could not be verified. */
    force?: boolean;
  };
}

export interface RuntimeProfileResults {
  create: { profile: RuntimeProfileView };
  update: { profile: RuntimeProfileView };
  delete: {
    profileId: string;
    credentialsCleared: boolean;
    cleanupStatus?: RuntimeProfileCleanupStatus;
  };
}
