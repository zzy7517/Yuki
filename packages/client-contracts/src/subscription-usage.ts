/**
 * The `subscription` target: what each of a machine's own clients says is left of its plan.
 *
 * Five native sources, each read on the machine that holds its sign-in: Antigravity (`antigravity`), whose
 * allowance is two pools of models (Gemini, Claude and GPT); Cursor (`cursor`), whose allowance is
 * one plan or two model pools; Codex (`codex`); Claude Code (`claude`); and
 * Mistral Vibe (`vibe`). A separate Claude or Codex account is its own reading, never a pool of Antigravity's.
 *
 * Three rules the shapes here keep, because a page that broke them would lie:
 *
 * - A window that is absent is unknown. It is never a reading of 0, and a reading of 0 is a real
 *   window with `usedRatio: 0`, drawn as such.
 * - `usedRatio` is consumed, not left, from 0 to 1. A runtime that reports what is left is
 *   converted by the reader that knows that runtime's own shape (`usedRatioFromRemaining`), and
 *   never rounded up into "used up".
 * - A reading says when it was taken (`sampledAt`) and why it is not a reading (`reason`, a code).
 *   The runtime's own text, an email or a credential never comes over the wire.
 *
 * The host keeps a reading for {@link SUBSCRIPTION_STANDS_MS} and asks again only when someone
 * asks, and never more often than {@link SUBSCRIPTION_FLOOR_MS} per source and machine, forced or
 * not: a page reads the cache, and a refresh is a person's click.
 */

/** The native sources this host reads. Antigravity's two pools are one source, as its own reply is one. */
export const SUBSCRIPTION_SOURCES = [
  "antigravity",
  "cursor",
  "codex",
  "claude",
  "vibe",
] as const;
export type NativeSubscriptionSource = (typeof SUBSCRIPTION_SOURCES)[number];
/** Magpie can supply additional named accounts, but has no native reader. */
export type SubscriptionSource = NativeSubscriptionSource | "magpie";

/** Whether a string names a native subscription runtime. */
export function isSubscriptionSource(
  value: unknown,
): value is NativeSubscriptionSource {
  return (
    typeof value === "string" &&
    (SUBSCRIPTION_SOURCES as readonly string[]).includes(value)
  );
}

/** How long a reading stands before an unforced refresh asks the runtime again. */
export const SUBSCRIPTION_STANDS_MS = 10 * 60_000;
/** The least time between two asks of one source on one machine, a forced refresh included. */
export const SUBSCRIPTION_FLOOR_MS = 30_000;

/**
 * One limit bucket of a pool: what part of it is spent, over what window, resetting when.
 *
 * `id` is the runtime's own key for the window when it has one, so a page can follow one window
 * across readings; `label` is the runtime's own words and may be reworded between reads.
 */
export interface SubscriptionWindow {
  id: string;
  label: string;
  /** The window's length, when the runtime reports it or its key names it (5h, 7d, a month). */
  durationMs?: number;
  /** Consumed fraction, from 0 to 1: `1` is used up, `0` is untouched, and both are readings. */
  usedRatio: number;
  /** Epoch milliseconds of the next reset, when the runtime says one. */
  resetsAt?: number;
}

/**
 * What a window is tied to, in the runtime's own terms: the whole account, a group of models the
 * runtime limits together (Antigravity's "Claude and GPT models"), one model, or a window the
 * runtime gave without saying which (Antigravity's third-party pools are not models of the
 * account, and are not the account either).
 */
export type SubscriptionScope = "account" | "models" | "model" | "unknown";

/** A group of windows that share a limit: a pool a page draws as one row of bars. */
export interface SubscriptionPool {
  /** Stable across readings: `account`, `unknown`, or `<scope>:<the runtime's name>`. */
  id: string;
  /** The runtime's own name for the group or the model; absent for the account and unknown. */
  name?: string;
  scope: SubscriptionScope;
  /** By window length, shortest first; a window whose length is unknown goes last. */
  windows: SubscriptionWindow[];
}

/** Why a source has no reading, or why the reading it had did not move. */
export const SUBSCRIPTION_UNAVAILABLE_REASONS = [
  /** The runtime is not on that machine. */
  "not_installed",
  /** It is there and nobody is signed in. */
  "not_signed_in",
  /** It is signed in, and the sign-in cannot be read here (another platform's store). */
  "credentials_missing",
  /** The sign-in it holds is expired; only the runtime itself may renew it. */
  "credentials_expired",
  /** The runtime refused the sign-in it holds. */
  "credentials_rejected",
  /** The sign-in lacks what reading the allowance needs. */
  "scope_missing",
  /** This account is billed another way and has no subscription allowance to report. */
  "no_subscription",
  /** This version or build of the runtime cannot report an allowance. */
  "usage_unsupported",
] as const;
export type SubscriptionUnavailableReason =
  (typeof SUBSCRIPTION_UNAVAILABLE_REASONS)[number];

/** Why an ask failed. None of these is a reading: what stands is what the last one said. */
export const SUBSCRIPTION_FAILURE_REASONS = [
  /** The machine did not answer: it is not linked, or its program is not running. */
  "machine_offline",
  /** It did not answer in time. */
  "timeout",
  /** The network, or the runtime's own server, refused or failed. */
  "provider_error",
  /** The runtime asked not to be asked this often. */
  "rate_limited",
  /** It answered something no reading can be made of. */
  "unreadable",
  "unknown",
] as const;
export type SubscriptionFailureReason =
  (typeof SUBSCRIPTION_FAILURE_REASONS)[number];

export type SubscriptionReason =
  | SubscriptionUnavailableReason
  | SubscriptionFailureReason;

/** Whether a reason means "there is nothing to read here" rather than "the ask failed". */
export function isSubscriptionUnavailable(
  reason: SubscriptionReason,
): reason is SubscriptionUnavailableReason {
  return (SUBSCRIPTION_UNAVAILABLE_REASONS as readonly string[]).includes(
    reason,
  );
}

/**
 * Where a source stands: never asked (`idle`); a reading (`ok`); nothing to read there
 * (`unavailable`, with why); or an ask that failed (`error`, which keeps the last reading's pools
 * and their `sampledAt` so a bar does not empty for a transient failure).
 */
export type SubscriptionStatus = "idle" | "ok" | "unavailable" | "error";

/** One source, on one machine (native default home or a named account). */
export interface SubscriptionReading {
  source: SubscriptionSource;
  /** Isolated profile ID or opaque Magpie account ID. Absent for the native default. */
  profileId?: string;
  /** Display label of the named account. */
  profileLabel?: string;
  /** Optional key for a bundled provider mark on an additional Magpie account. */
  brandId?: string;
  viaMagpie?: boolean;
  status: SubscriptionStatus;
  /** The pools this reading holds, by the runtime's own groups. Kept on a transient error. */
  pools: SubscriptionPool[];
  /** When the pools were read (epoch ms). The reading is as old as this says it is. */
  sampledAt?: number;
  /** When this host last asked the source on that machine (epoch ms), failure included. */
  readAt?: number;
  /** The plan the runtime shows for the account (`max`, `pro`, `business`); never an email. */
  plan?: string;
  /** The runtime says nothing can run: every pool is used up, and no credit covers it. */
  rateLimited: boolean;
  /** Why there is no reading, or why the last ask failed and the pools did not move. */
  reason?: SubscriptionReason;
}

/** One machine's sources, as the page following this target reads them. */
export interface SubscriptionMachine {
  machineId: string;
  magpieDetected?: boolean;
  /**
   * Magpie's saved cards are there on this machine and could not be read the last time they
   * were asked for. What is shown of them is what was read before; the next refresh asks again,
   * for a reading that failed is not kept. Absent from an older host.
   */
  magpieUnread?: true;
  useMagpie?: boolean;
  readings: SubscriptionReading[];
  /** Named accounts, including isolated profiles and additional Magpie cards. */
  profileReadings?: SubscriptionReading[];
}

/* ------------------------------------------------------------------ ratios */

/** A runtime's used percentage (`0..100`, or a fraction above 1) as `usedRatio`. */
export function usedRatioFromPercent(
  percent: number | undefined,
): number | undefined {
  if (percent === undefined || !Number.isFinite(percent) || percent < 0) {
    return undefined;
  }
  // Reaching 1 only at or past 100: a window with quota left is never drawn as used up.
  return Math.min(1, percent / 100);
}

/** Used and allowed counts (a request allowance, a budget) as `usedRatio`. */
export function usedRatioFromCounts(
  used: number | undefined,
  limit: number | undefined,
): number | undefined {
  if (used === undefined || limit === undefined) {
    return undefined;
  }
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) {
    return undefined;
  }
  if (used < 0) {
    return undefined;
  }
  return Math.min(1, used / limit);
}

/**
 * A runtime's leftover fraction (`1` untouched, `0` used up) as `usedRatio`. A bucket with
 * anything left stays under 1; a leftover that is absent or out of range is unknown, not 0.
 */
export function usedRatioFromRemaining(
  remaining: number | undefined,
): number | undefined {
  if (remaining === undefined) {
    return undefined;
  }
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) {
    return undefined;
  }
  return usedRatioFromPercent((1 - remaining) * 100);
}

/**
 * Whether a reading is older than it stands, as `now` sees it: what a page shows a stale mark for.
 * A reading that was never taken is not stale, it is absent.
 */
export function subscriptionIsStale(
  reading: SubscriptionReading,
  now: number,
): boolean {
  if (reading.status === "idle") {
    return false;
  }
  const at = reading.sampledAt ?? reading.readAt;
  return at !== undefined && now - at > SUBSCRIPTION_STANDS_MS;
}
