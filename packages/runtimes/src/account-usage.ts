/*
 * Asking one runtime for its own account usage, for the host and for the machine's own program:
 * the installation that is there decides what can be asked, and the runtime's own reader answers.
 *
 * Two processes ask this — the host for its machine, the remote program for the machine it runs
 * on — so the rule lives here rather than in either of them. Nothing is written: a reader only
 * observes, and a sign-in that is stale is reported, never renewed (`AccountUsageSnapshot`).
 */
import type {
  AccountUsageRuntime,
  AccountUsageSnapshot,
  AccountUsageWindow,
  SessionEnvOverlay,
} from "./contracts";

/** Why a reader could not answer, in words a page can act on and nothing of the runtime's own. */
export type AccountUsageFailureReason =
  | "rate_limited"
  | "provider_error"
  | "unreadable"
  | "timeout";

/** A read that failed in a way a caller names, carrying no runtime text or response body. */
export class AccountUsageError extends Error {
  readonly reason: AccountUsageFailureReason;
  /** The reader cannot attribute an earlier sample to this sign-in. */
  readonly discardPrevious: boolean;

  constructor(reason: AccountUsageFailureReason, discardPrevious = false) {
    super(reason);
    this.name = "AccountUsageError";
    this.reason = reason;
    this.discardPrevious = discardPrevious;
  }
}

/**
 * What asking says: a reading; or that this machine cannot be asked — its runtime is not installed,
 * or this build of it has no reader; or that the ask failed and why. They are told apart because a
 * page does something different for each: install it, nothing to install, or ask again later.
 */
export type AccountRead =
  | { readonly kind: "snapshot"; readonly snapshot: AccountUsageSnapshot }
  | { readonly kind: "not_installed" }
  | { readonly kind: "no_reader" }
  | {
      readonly kind: "failed";
      readonly reason: AccountUsageFailureReason;
      readonly discardPrevious?: boolean;
    };

/** How long a runtime's installation probe may take, whatever the read is given. */
const PROBE_MS = 20_000;

/**
 * Whether this runtime's usage reader explicitly honors an isolated config-dir
 * environment variable (and that variable is set in `env`). When false, isolated
 * profile quota reads fail closed with `unsupported` rather than leaking the
 * machine's default-account usage.
 */
export function supportsIsolatedAccountUsage(
  runtime: AccountUsageRuntime,
  env: SessionEnvOverlay | undefined,
): boolean {
  const dirEnv = runtime.credentials?.usageDirectoryEnv;
  if (dirEnv === undefined || dirEnv === "" || !env) {
    return false;
  }
  const value = env[dirEnv];
  return typeof value === "string" && value.trim().length > 0;
}

/** One runtime's account usage, from the machine this runs on. */
export async function accountUsageOf(
  runtime: AccountUsageRuntime,
  options: {
    timeoutMs: number;
    env?: SessionEnvOverlay;
    /** True when reading an isolated account profile rather than the host default home. */
    isolatedProfile?: boolean;
  },
): Promise<AccountRead> {
  const read = runtime.accountUsage;
  if (!read) {
    return { kind: "no_reader" };
  }
  if (
    options.isolatedProfile === true &&
    !supportsIsolatedAccountUsage(runtime, options.env)
  ) {
    return {
      kind: "snapshot",
      snapshot: { kind: "unsupported", reason: "capability_unavailable" },
    };
  }
  const deadline = Date.now() + options.timeoutMs;
  try {
    const found = await runtime.installation?.({
      timeoutMs: Math.min(options.timeoutMs, PROBE_MS),
    });
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) {
      return { kind: "failed", reason: "timeout" };
    }
    if (found?.kind === "unsupported") {
      return { kind: "no_reader" };
    }
    if (found?.kind !== "available") {
      return { kind: "not_installed" };
    }
    const snapshot = publicSnapshot(
      await read(found, {
        timeoutMs,
        limitResetDetails: false,
        ...(options.env === undefined ? {} : { env: options.env }),
      }),
    );
    return { kind: "snapshot", snapshot };
  } catch (error) {
    return {
      kind: "failed",
      ...(error instanceof AccountUsageError &&
        error.discardPrevious && { discardPrevious: true }),
      reason:
        error instanceof AccountUsageError ? error.reason : "provider_error",
    };
  }
}

/** Copy only quota fields before crossing even the daemon-to-host boundary. */
function publicSnapshot(snapshot: AccountUsageSnapshot): AccountUsageSnapshot {
  switch (snapshot.kind) {
    case "unavailable":
      return { kind: snapshot.kind, reason: snapshot.reason };
    case "unsupported":
      return {
        kind: snapshot.kind,
        ...(snapshot.reason && { reason: snapshot.reason }),
      };
    case "reauth_required":
      return {
        kind: snapshot.kind,
        ...(snapshot.reason && { reason: snapshot.reason }),
      };
    case "available": {
      const windows: AccountUsageWindow[] = [];
      for (const {
        label,
        id,
        scope,
        usedRatio,
        durationMs,
        resetsAt,
      } of snapshot.windows) {
        if (scope && scope.kind !== "account" && !publicName(scope.name)) {
          continue;
        }
        windows.push({
          label: publicName(label) ? label : "Limit",
          usedRatio,
          ...(id && publicName(id) && { id }),
          ...(scope && {
            scope:
              scope.kind === "account"
                ? { kind: "account" }
                : { kind: scope.kind, name: scope.name },
          }),
          ...(durationMs && Number.isFinite(durationMs) && { durationMs }),
          ...(resetsAt &&
            Number.isFinite(Date.parse(resetsAt)) && { resetsAt }),
        });
      }
      return {
        kind: "available",
        windows,
        rateLimited: snapshot.rateLimited,
        ...(snapshot.plan &&
          /^(?:free|pro|plus|business|enterprise|team|max|ultra|go|edu)$/iu.test(
            snapshot.plan,
          ) && { plan: snapshot.plan }),
      };
    }
  }
}

function publicName(value: string): boolean {
  return (
    /^[\p{L}\p{N} .·()_:/&+-]{1,96}$/u.test(value) &&
    !/(?:bearer|token|secret|sk-|[a-z0-9_-]{32})/iu.test(value)
  );
}
