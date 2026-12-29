/*
 * Unified cursor-agent reports the active account's plan through `usage --json`.
 * Legacy Cursor uses the CLI's auth.json and the dashboard's usage-summary.
 * That route reads the two model pools or the overall plan, leaves IDE-only
 * credentials alone and never attempts to renew an expired token.
 */
import type {
  AccountUsageReadOptions,
  AvailableInstallation,
} from "./contracts";
import {
  oarUtcInstantFromDate as utcInstantFromDate,
  type OarAccountUsageReader as AccountUsageReader,
  type OarAccountUsageSnapshot as AccountUsageSnapshot,
  type OarAccountUsageWindow as AccountUsageWindow,
} from "./oar-boundary";
import {
  usedRatioFromCounts,
  usedRatioFromPercent,
} from "@yuki/client-contracts";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AccountUsageError } from "./account-usage";
import { runBoundedProcess } from "./process";

/** The dashboard the Cursor app itself reads its plan from. */
const USAGE_SUMMARY_URL = "https://cursor.com/api/usage-summary";
const TIMEOUT_MS = 10_000;

/** The two pools a Cursor plan is drawn as, in the runtime's own words. */
export const CURSOR_MODELS_POOL = "Cursor Models";
export const CURSOR_OTHER_MODELS_POOL = "Other Models";

type Fields = Record<string, unknown>;

interface SignIn {
  token: string;
  /** The token's own `exp` says it is over; only the CLI can renew it. */
  expired: boolean;
}

const fields = (value: unknown): Fields | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : null;

/** A number Cursor sent, or undefined: an absent figure is unknown, and `""` is not 0. */
function count(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value !== "string" || value.trim() === "") {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

/** The inherited environment with a read's overlay applied, as oar's sessions do. */
export function cursorEnvironment(
  overlay?: AccountUsageReadOptions["env"],
  inherited: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...inherited };
  for (const [key, value] of Object.entries(overlay ?? {})) {
    if (value === null) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

/** Where a Cursor sign-in may be: the platform's own place first, then the CLI's own file. */
export function cursorSignInFiles(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  const places: string[] = [];
  if (env.APPDATA !== undefined && env.APPDATA !== "") {
    places.push(join(env.APPDATA, "Cursor", "auth.json"));
  }
  const config = env.XDG_CONFIG_HOME ?? join(home, ".config");
  places.push(join(config, "cursor", "auth.json"));
  places.push(join(home, ".cursor", "auth.json"));
  return [...new Set(places)];
}

/** The token a Cursor sign-in left here, and whether its own expiry says it is over. */
export function readCursorSignIn(
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): SignIn | null {
  for (const file of cursorSignInFiles(env)) {
    let stored: string;
    try {
      stored = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const payload = fields(safeJson(stored));
    const token = text(payload?.accessToken) ?? text(payload?.access_token);
    if (token === undefined) {
      continue;
    }
    return { token, expired: cursorTokenExpired(token, now) };
  }
  return null;
}

function safeJson(stored: string): unknown {
  try {
    return JSON.parse(stored);
  } catch {
    return undefined;
  }
}

/** A JWT's payload, decoded and not verified: the sign-in's identity, and when it lapses. */
function jwtPayload(token: string): Fields | null {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }
  try {
    return fields(
      JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8")),
    );
  } catch {
    return null;
  }
}

function cursorTokenExpired(token: string, now: number): boolean {
  const expires = count(jwtPayload(token)?.exp);
  return expires !== undefined && expires * 1000 <= now;
}

/** The subject Cursor's dashboard cookie names before the token; undefined when it is not a JWT. */
export function cursorSubject(token: string): string | undefined {
  return text(jwtPayload(token)?.sub);
}

/**
 * `usage-summary` as a reading. Cursor reports the plan's share used, not what is left; a pool it
 * says nothing about is left out rather than drawn as untouched, and a pool it reports as 0% is a
 * reading of 0.
 */
export function projectCursorUsage(payload: unknown): AccountUsageSnapshot {
  const root = fields(payload);
  const usage = fields(root?.individualUsage);
  const plan = enabledPool(usage?.plan) ?? enabledPool(usage?.overall);
  if (plan === null) {
    return { kind: "unsupported", reason: "quota_unavailable" };
  }
  const cycle = cycleOf(root);
  const windows: AccountUsageWindow[] = [];
  const pools = [
    { id: "cursor-models", name: CURSOR_MODELS_POOL, field: "autoPercentUsed" },
    {
      id: "other-models",
      name: CURSOR_OTHER_MODELS_POOL,
      field: "apiPercentUsed",
    },
  ] as const;
  for (const pool of pools) {
    const usedRatio = usedRatioFromPercent(count(plan[pool.field]));
    if (usedRatio === undefined) {
      continue;
    }
    windows.push({
      label: pool.name,
      id: pool.id,
      usedRatio,
      ...(cycle.durationMs === undefined
        ? {}
        : { durationMs: cycle.durationMs }),
      ...(cycle.resetsAt === undefined ? {} : { resetsAt: cycle.resetsAt }),
      scope: { kind: "models", name: pool.name },
    });
  }
  if (windows.length === 0) {
    // No pool figures: the plan's own share, when Cursor reports one, is the whole allowance.
    const usedRatio =
      usedRatioFromPercent(count(plan.totalPercentUsed)) ??
      usedRatioFromCounts(count(plan.used), count(plan.limit));
    if (usedRatio === undefined) {
      return { kind: "unsupported", reason: "quota_unavailable" };
    }
    windows.push({
      label: "Plan",
      id: "plan",
      usedRatio,
      ...(cycle.durationMs === undefined
        ? {}
        : { durationMs: cycle.durationMs }),
      ...(cycle.resetsAt === undefined ? {} : { resetsAt: cycle.resetsAt }),
      scope: { kind: "account" },
    });
  }
  const membershipType = text(root?.membershipType);
  const unlimited = root?.isUnlimited === true;
  return {
    kind: "available",
    // Cursor says nothing can run only when every pool it named is used up, and the plan is capped.
    rateLimited: !unlimited && windows.every((one) => one.usedRatio >= 1),
    windows,
    ...(membershipType === undefined ? {} : { plan: membershipType }),
  };
}

/** A pool Cursor turned off is not a reading: it is not counted, and not drawn as room either. */
function enabledPool(value: unknown): Fields | null {
  const pool = fields(value);
  return pool === null || pool.enabled === false ? null : pool;
}

/** The billing cycle the allowance runs over: its length, and the instant it resets. */
function cycleOf(root: Fields | null): {
  durationMs?: number;
  resetsAt?: AccountUsageWindow["resetsAt"];
} {
  const start = instant(root?.billingCycleStart);
  const end = instant(root?.billingCycleEnd);
  const durationMs =
    start !== undefined && end !== undefined && end > start
      ? end - start
      : undefined;
  const resetsAt = end === undefined ? undefined : toUtcInstant(end);
  return {
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

/** Cursor's dashboard mixes seconds and milliseconds; a figure past 1e12 is already milliseconds. */
function instant(value: unknown): number | undefined {
  const figure = count(value);
  if (figure !== undefined) {
    return figure > 1e12 ? figure : figure * 1000;
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function toUtcInstant(at: number): AccountUsageWindow["resetsAt"] {
  return utcInstantFromDate(new Date(at)) ?? undefined;
}

/** A unified installation can leave an unrelated, expired legacy auth.json behind. */
async function unifiedUsage(
  command: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<AccountUsageSnapshot> {
  const result = await runBoundedProcess(command, ["usage", "--json"], {
    env,
    limitMs: timeoutMs,
    settleOnTimeout: true,
  });
  if (result.timedOut) {
    throw new AccountUsageError("timeout");
  }
  if (result.tooMuch) {
    throw new AccountUsageError("unreadable");
  }
  if (result.code !== 0) {
    throw new AccountUsageError("provider_error");
  }
  const usage = fields(safeJson(result.stdout));
  const usedRatio = usedRatioFromPercent(
    typeof usage?.usedPercent === "number" ? usage.usedPercent : undefined,
  );
  if (usage?.status !== "ok" || usedRatio === undefined) {
    throw new AccountUsageError("unreadable");
  }
  const plan = text(usage.plan);
  const resetsAt =
    typeof usage.resetsAt === "string"
      ? utcInstantFromDate(new Date(usage.resetsAt))
      : undefined;
  return {
    kind: "available",
    rateLimited: usedRatio >= 1,
    ...(plan !== undefined && { plan }),
    windows: [
      {
        id: "plan",
        label: "Plan",
        scope: { kind: "account" },
        usedRatio,
        ...(usage.period === "weekly" && { durationMs: 7 * 24 * 3_600_000 }),
        ...(resetsAt && { resetsAt }),
      },
    ],
  };
}

export const cursorAccountUsage: AccountUsageReader = async (
  installation: AvailableInstallation,
  options = {},
) => {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const env = cursorEnvironment(options.env);
  // Older cursor-agent versions can interpret unrecognized commands as prompts.
  if (
    installation.via === "executable" &&
    /^grok\s+.*\[unified\]/iu.test(installation.version ?? "")
  ) {
    return unifiedUsage(installation.command, env, timeoutMs);
  }
  const signIn = readCursorSignIn(env);
  if (signIn === null) {
    return { kind: "reauth_required", reason: "credentials_missing" };
  }
  if (signIn.expired) {
    return { kind: "unavailable", reason: "access_token_expired" };
  }
  const reply = await ask(signIn.token, timeoutMs);
  if (reply.status === 401 || reply.status === 403) {
    return { kind: "reauth_required", reason: "credentials_rejected" };
  }
  if (reply.status === 429) {
    throw new AccountUsageError("rate_limited");
  }
  if (!reply.ok) {
    throw new AccountUsageError("provider_error");
  }
  const payload = await reply.json().catch(() => undefined);
  if (payload === undefined) {
    throw new AccountUsageError("unreadable");
  }
  return projectCursorUsage(payload);
};

async function ask(token: string, timeoutMs: number): Promise<Response> {
  const subject = cursorSubject(token);
  const cookie =
    subject === undefined
      ? `WorkosCursorSessionToken=${encodeURIComponent(token)}`
      : `WorkosCursorSessionToken=${encodeURIComponent(subject)}%3A%3A${token}`;
  try {
    return await fetch(USAGE_SUMMARY_URL, {
      redirect: "error",
      headers: {
        Accept: "application/json",
        Origin: "https://cursor.com",
        Referer: "https://cursor.com/dashboard",
        Cookie: cookie,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new AccountUsageError(
      error instanceof Error && error.name === "TimeoutError"
        ? "timeout"
        : "provider_error",
    );
  }
}
