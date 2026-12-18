/*
 * Cursor's allowance, from redacted replies: its two pools, a real 0, a pool it says nothing about,
 * a plan with no pool figures, and a sign-in that is absent, expired or refused. Nothing here
 * reaches cursor.com: the replies are the dashboard's own shapes, with every value changed.
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AccountUsageSnapshot,
  AccountUsageWindow,
  AvailableInstallation,
} from "@botiverse/oar";
import {
  cursorAccountUsage,
  cursorSignInFiles,
  projectCursorUsage,
  readCursorSignIn,
} from "../src/cursor-account-usage";

/** A sign-in the CLI would have left: a JWT whose payload says who and until when. */
function token(expiresAt = 2_000_000_000, subject = "user_redacted"): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "HS256", typ: "JWT" }),
    encode({ sub: subject, exp: expiresAt }),
    "signature",
  ].join(".");
}

const INSTALLATION = {
  kind: "available",
  via: "executable",
  command: "/usr/local/bin/cursor-agent",
} as AvailableInstallation;

/** Cursor's dashboard, as it answers for a plan of two pools. */
const SUMMARY = {
  billingCycleStart: "2026-11-01T00:00:00.000Z",
  billingCycleEnd: "2026-12-01T00:00:00.000Z",
  membershipType: "pro",
  isUnlimited: false,
  individualUsage: {
    plan: {
      enabled: true,
      used: 700,
      limit: 2000,
      totalPercentUsed: 35,
      autoPercentUsed: 17,
      apiPercentUsed: 0,
    },
    overall: { enabled: false },
  },
};

function windowsOf(snapshot: AccountUsageSnapshot): AccountUsageWindow[] {
  return snapshot.kind === "available" ? [...snapshot.windows] : [];
}

describe("cursor's plan allowance", () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  function signInHome(stored: unknown): string {
    const home = mkdtempSync(join(tmpdir(), "yuki-cursor-"));
    dirs.push(home);
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(join(home, ".cursor", "auth.json"), JSON.stringify(stored));
    return home;
  }

  it("reads the two pools, and keeps a pool that is really at 0", () => {
    const snapshot = projectCursorUsage(SUMMARY);
    const windows = windowsOf(snapshot);
    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({
      id: "cursor-models",
      label: "Cursor Models",
      usedRatio: 0.17,
      // One billing cycle: its end is the reset both pools share.
      durationMs: 30 * 24 * 3_600_000,
      resetsAt: "2026-12-01T00:00:00.000Z",
      scope: { kind: "models", name: "Cursor Models" },
    });
    expect(windows[1]).toMatchObject({
      id: "other-models",
      label: "Other Models",
      usedRatio: 0,
    });
    expect(snapshot).toMatchObject({
      kind: "available",
      plan: "pro",
      rateLimited: false,
    });
  });

  it("leaves out a pool cursor said nothing about, and never draws it as untouched", () => {
    const snapshot = projectCursorUsage({
      ...SUMMARY,
      individualUsage: {
        plan: { enabled: true, autoPercentUsed: 92 },
      },
    });
    expect(windowsOf(snapshot).map((one) => one.id)).toEqual(["cursor-models"]);
    expect(windowsOf(snapshot)[0]?.usedRatio).toBeCloseTo(0.92, 6);
  });

  it("falls back to the plan's own share, then to its counts, when no pool is named", () => {
    const share = projectCursorUsage({
      ...SUMMARY,
      individualUsage: { plan: { enabled: true, totalPercentUsed: 40 } },
    });
    expect(windowsOf(share)).toEqual([
      expect.objectContaining({
        id: "plan",
        usedRatio: 0.4,
        scope: { kind: "account" },
      }),
    ]);
    const counts = projectCursorUsage({
      ...SUMMARY,
      individualUsage: { plan: { enabled: true, used: 500, limit: 2000 } },
    });
    expect(windowsOf(counts)).toEqual([
      expect.objectContaining({ id: "plan", usedRatio: 0.25 }),
    ]);
  });

  it("uses the account-wide pool for a team seat whose own pool is turned off", () => {
    const snapshot = projectCursorUsage({
      ...SUMMARY,
      individualUsage: {
        plan: { enabled: false, autoPercentUsed: 100 },
        overall: { enabled: true, autoPercentUsed: 5, apiPercentUsed: 30 },
      },
    });
    expect(windowsOf(snapshot).map((one) => one.usedRatio)).toEqual([
      0.05, 0.3,
    ]);
  });

  it("says nothing can run only when every pool it named is used up", () => {
    expect(
      projectCursorUsage({
        ...SUMMARY,
        individualUsage: {
          plan: { enabled: true, autoPercentUsed: 100, apiPercentUsed: 100 },
        },
      }),
    ).toMatchObject({ kind: "available", rateLimited: true });
    expect(
      projectCursorUsage({
        ...SUMMARY,
        isUnlimited: true,
        individualUsage: {
          plan: { enabled: true, autoPercentUsed: 100, apiPercentUsed: 100 },
        },
      }),
    ).toMatchObject({ rateLimited: false });
  });

  it("answers that there is no allowance at all when no figure can be read", () => {
    expect(
      projectCursorUsage({
        ...SUMMARY,
        individualUsage: { plan: { enabled: true } },
      }),
    ).toEqual({ kind: "unsupported", reason: "quota_unavailable" });
    expect(projectCursorUsage({})).toEqual({
      kind: "unsupported",
      reason: "quota_unavailable",
    });
  });
});

describe("cursor's sign-in", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  function home(stored?: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), "yuki-cursor-"));
    dirs.push(dir);
    if (stored !== undefined) {
      mkdirSync(join(dir, ".cursor"), { recursive: true });
      writeFileSync(join(dir, ".cursor", "auth.json"), JSON.stringify(stored));
    }
    return dir;
  }

  it("looks in the platform's own place and the CLI's", () => {
    const files = cursorSignInFiles({
      HOME: "/home/redacted",
      XDG_CONFIG_HOME: "/home/redacted/.config",
      APPDATA: "/appdata",
    });
    expect(files).toEqual([
      "/appdata/Cursor/auth.json",
      "/home/redacted/.config/cursor/auth.json",
      "/home/redacted/.cursor/auth.json",
    ]);
  });

  it("reads the token the CLI stored, and its own expiry", () => {
    const fresh = readCursorSignIn({ HOME: home({ accessToken: token() }) });
    expect(fresh).toMatchObject({ expired: false });
    const stale = readCursorSignIn(
      { HOME: home({ access_token: token(1_000) }) },
      Date.now(),
    );
    expect(stale).toMatchObject({ expired: true });
    expect(readCursorSignIn({ HOME: home() })).toBeNull();
    expect(
      readCursorSignIn({ HOME: home({ refresh: "no-token" }) }),
    ).toBeNull();
  });

  it("reports a missing sign-in, an expired one, and a refused one, and renews nothing", async () => {
    expect(
      await cursorAccountUsage(INSTALLATION, {
        env: { HOME: home(), XDG_CONFIG_HOME: null },
      }),
    ).toEqual({ kind: "reauth_required", reason: "credentials_missing" });
    expect(
      await cursorAccountUsage(INSTALLATION, {
        env: {
          HOME: home({ accessToken: token(1_000) }),
          XDG_CONFIG_HOME: null,
        },
      }),
    ).toEqual({ kind: "unavailable", reason: "access_token_expired" });

    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      asked.push(
        `${url} ${String((init.headers as Record<string, string>).Cookie)}`,
      );
      return new Response("{}", { status: 401 });
    });
    expect(
      await cursorAccountUsage(INSTALLATION, {
        env: { HOME: home({ accessToken: token() }), XDG_CONFIG_HOME: null },
      }),
    ).toEqual({ kind: "reauth_required", reason: "credentials_rejected" });
    // The dashboard is asked with the cookie its own app uses: the subject, then the token.
    expect(asked[0]).toBe(
      `https://cursor.com/api/usage-summary WorkosCursorSessionToken=user_redacted%3A%3A${encodeURIComponent(token())}`,
    );
  });

  it("reads a reply into the pools, and names its own failures", async () => {
    vi.stubGlobal("fetch", async () => Response.json(SUMMARY));
    const snapshot = await cursorAccountUsage(INSTALLATION, {
      env: { HOME: home({ accessToken: token() }), XDG_CONFIG_HOME: null },
    });
    expect(windowsOf(snapshot).map((one) => one.id)).toEqual([
      "cursor-models",
      "other-models",
    ]);

    vi.stubGlobal("fetch", async () => new Response("{}", { status: 429 }));
    await expect(
      cursorAccountUsage(INSTALLATION, {
        env: { HOME: home({ accessToken: token() }), XDG_CONFIG_HOME: null },
      }),
    ).rejects.toMatchObject({ reason: "rate_limited" });

    vi.stubGlobal(
      "fetch",
      async () => new Response("no json", { status: 502 }),
    );
    await expect(
      cursorAccountUsage(INSTALLATION, {
        env: { HOME: home({ accessToken: token() }), XDG_CONFIG_HOME: null },
      }),
    ).rejects.toMatchObject({ reason: "provider_error" });
  });
});
