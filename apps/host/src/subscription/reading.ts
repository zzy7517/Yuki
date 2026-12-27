/*
 * What a runtime's own account usage says, as the `subscription` target states it.
 *
 * One snapshot becomes one reading: the pools a runtime limits together (Antigravity's "Gemini
 * models" and "Claude and GPT models", Cursor's two, Claude's account and model windows), each with
 * the windows it runs over. Two rules hold here whatever the runtime said:
 *
 * - A window with no usable figure is left out. Absent is unknown, and unknown is never drawn as
 *   "0% used": a pool the runtime did not report is a pool this reading does not claim.
 * - A runtime's own text, its account email and its credentials never reach the wire. What a page
 *   needs is a code (`reason`) and the runtime's names for its own pools and windows.
 */
import type { AccountRead } from "@yuki/runtimes";
import type {
  AccountUsageUnsupportedReason,
  AccountUsageWindow,
} from "@botiverse/oar";
import type {
  SubscriptionPool,
  SubscriptionReading,
  SubscriptionScope,
  SubscriptionSource,
  SubscriptionUnavailableReason,
} from "@yuki/client-contracts";

/** What a source says about itself: every answer but a failed ask, which is the module's to keep. */
export type SourceAnswer = Exclude<AccountRead, { kind: "failed" }>;

/** One answer as the reading it is, taken at `at` (epoch ms). */
export function subscriptionReadingOf(
  source: SubscriptionSource,
  read: SourceAnswer,
  at: number,
): SubscriptionReading {
  if (read.kind === "not_installed") {
    return unavailable(source, "not_installed", at);
  }
  if (read.kind === "no_reader") {
    return unavailable(source, "usage_unsupported", at);
  }
  const snapshot = read.snapshot;
  switch (snapshot.kind) {
    case "available": {
      const pools = subscriptionPoolsOf(snapshot.windows);
      if (pools.length === 0) {
        // It answered, and named no window this reading can stand on.
        return unavailable(source, "usage_unsupported", at);
      }
      return {
        source,
        status: "ok",
        pools,
        sampledAt: at,
        readAt: at,
        rateLimited: snapshot.rateLimited,
        ...(snapshot.plan === undefined ? {} : { plan: snapshot.plan }),
      };
    }
    case "unavailable":
      // Its own sign-in lapsed; only the runtime itself may renew it.
      return unavailable(source, "credentials_expired", at);
    case "reauth_required":
      return unavailable(source, reauthReason(snapshot.reason), at);
    case "unsupported":
      return unavailable(source, unsupportedReason(snapshot.reason), at);
  }
}

/** Nothing to read on that machine, said as why; a reading it had before does not stand in. */
function unavailable(
  source: SubscriptionSource,
  reason: SubscriptionUnavailableReason,
  at: number,
): SubscriptionReading {
  return {
    source,
    status: "unavailable",
    pools: [],
    readAt: at,
    rateLimited: false,
    reason,
  };
}

function reauthReason(
  reason:
    | "not_authenticated"
    | "credentials_missing"
    | "scope_missing"
    | "credentials_rejected"
    | undefined,
): SubscriptionUnavailableReason {
  switch (reason) {
    case "credentials_missing":
      return "credentials_missing";
    case "scope_missing":
      return "scope_missing";
    case "credentials_rejected":
      return "credentials_rejected";
    case "not_authenticated":
    case undefined:
      return "not_signed_in";
  }
}

function unsupportedReason(
  reason: AccountUsageUnsupportedReason | undefined,
): SubscriptionUnavailableReason {
  // Signing in with a key bills another way: there is no plan allowance to report.
  return reason === "unsupported_auth_mode"
    ? "no_subscription"
    : "usage_unsupported";
}

/* ------------------------------------------------------------------- pools */

/**
 * A snapshot's windows grouped by what the runtime ties them to. The order is the runtime's own:
 * a group it named first is drawn first.
 */
export function subscriptionPoolsOf(
  windows: readonly AccountUsageWindow[],
): SubscriptionPool[] {
  const pools = new Map<string, SubscriptionPool>();
  for (const window of windows) {
    const usedRatio = usableRatio(window.usedRatio);
    if (usedRatio === undefined) {
      continue;
    }
    const { id, name, scope } = poolOf(window);
    const pool = pools.get(id) ?? {
      id,
      scope,
      windows: [],
      ...(name === undefined ? {} : { name }),
    };
    const windowId = windowIdOf(window);
    if (pool.windows.some((one) => one.id === windowId)) {
      continue;
    }
    const resetsAt = instantOf(window.resetsAt);
    pool.windows.push({
      id: windowId,
      label: window.label.trim() === "" ? windowId : window.label.trim(),
      usedRatio,
      ...(window.durationMs === undefined || window.durationMs <= 0
        ? {}
        : { durationMs: window.durationMs }),
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
    pools.set(id, pool);
  }
  for (const pool of pools.values()) {
    pool.windows.sort(byLength);
  }
  return [...pools.values()];
}

/** A window's own group: the account's, a model group's, one model's, or one it did not name. */
function poolOf(window: AccountUsageWindow): {
  id: string;
  name?: string;
  scope: SubscriptionScope;
} {
  const scope = window.scope;
  if (scope === undefined) {
    return { id: "unknown", scope: "unknown" };
  }
  if (scope.kind === "account") {
    return { id: "account", scope: "account" };
  }
  const name = scope.name.trim();
  if (name === "") {
    return { id: "unknown", scope: "unknown" };
  }
  return { id: `${scope.kind}:${name}`, name, scope: scope.kind };
}

/**
 * A window's key across readings: prefer the runtime's own stable `id`, else its `durationMs`
 * length (`window:<ms>`). Only when a runtime provides neither `id` nor `durationMs` do we fall
 * back to the normalized `label` (whose key changes if the upstream wording changes).
 */
function windowIdOf(window: AccountUsageWindow): string {
  const own = window.id?.trim();
  if (own !== undefined && own !== "") {
    return own;
  }
  if (window.durationMs !== undefined && window.durationMs > 0) {
    return `window:${window.durationMs}`;
  }
  return `label:${window.label.trim().toLowerCase()}`;
}

/** Shortest window first, as a page draws them; one whose length is unknown goes last. */
function byLength(
  a: { durationMs?: number },
  b: { durationMs?: number },
): number {
  const left = a.durationMs ?? Number.POSITIVE_INFINITY;
  const right = b.durationMs ?? Number.POSITIVE_INFINITY;
  return left === right ? 0 : left - right;
}

/** A fraction a page can draw: from 0 to 1, and a real 0 is kept as one. */
function usableRatio(usedRatio: number): number | undefined {
  if (!Number.isFinite(usedRatio) || usedRatio < 0) {
    return undefined;
  }
  return Math.min(1, usedRatio);
}

/** A UTC instant (or a time Cursor sent) as epoch milliseconds. */
function instantOf(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}
