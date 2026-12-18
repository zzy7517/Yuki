/*
 * Asking one runtime for its own account usage, for the host and for the machine's own program:
 * the installation that is there decides what can be asked, and the runtime's own reader answers.
 *
 * Two processes ask this — the host for its machine, the remote program for the machine it runs
 * on — so the rule lives here rather than in either of them. Nothing is written: a reader only
 * observes, and a sign-in that is stale is reported, never renewed (`AccountUsageSnapshot`).
 */
import type {
  AccountUsageSnapshot,
  AvailableInstallation,
  Runtime,
} from "@botiverse/oar";

/** Why a reader could not answer, in words a page can act on and nothing of the runtime's own. */
export type AccountUsageFailureReason =
  | "rate_limited"
  | "provider_error"
  | "unreadable"
  | "timeout";

/** A read that failed in a way a caller names, carrying no runtime text or response body. */
export class AccountUsageError extends Error {
  readonly reason: AccountUsageFailureReason;

  constructor(reason: AccountUsageFailureReason) {
    super(reason);
    this.name = "AccountUsageError";
    this.reason = reason;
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
  | { readonly kind: "failed"; readonly reason: AccountUsageFailureReason };

/** How long a runtime's installation probe may take, whatever the read is given. */
const PROBE_MS = 20_000;

/** One runtime's account usage, from the machine this runs on. */
export async function accountUsageOf(
  runtime: Runtime,
  options: { timeoutMs: number },
): Promise<AccountRead> {
  const found = await installationOf(runtime, options.timeoutMs);
  if (found === null) return { kind: "not_installed" };
  const read = runtime.accountUsage;
  if (read === undefined) return { kind: "no_reader" };
  try {
    const snapshot = await read(found, {
      timeoutMs: options.timeoutMs,
      limitResetDetails: false,
    });
    return { kind: "snapshot", snapshot };
  } catch (error) {
    return {
      kind: "failed",
      reason:
        error instanceof AccountUsageError ? error.reason : "provider_error",
    };
  }
}

/** What the machine has installed of it, or null when it is not installed (or cannot be asked). */
async function installationOf(
  runtime: Runtime,
  timeoutMs: number,
): Promise<AvailableInstallation | null> {
  try {
    const snapshot = await runtime.installation?.({
      timeoutMs: Math.min(timeoutMs, PROBE_MS),
    });
    return snapshot?.kind === "available" ? snapshot : null;
  } catch {
    return null;
  }
}
