/*
 * The `subscription` target: the five sources of a machine read where their sign-ins are, kept so a
 * page never asks a vendor on a repaint. The answers here are redacted shapes of what the runtimes
 * themselves report — Antigravity's two model groups, Cursor's two pools, Codex's and Claude's
 * windows — and no reading is a real account's.
 */
import { expectPresent } from "../../../test/expect-present";
import type {
  MachineView,
  SubscriptionMachine,
  SubscriptionReading,
  SubscriptionSource,
} from "@yuki/client-contracts";
import { describe, expect, it } from "vitest";
import {
  accountUsageOf,
  type AccountRead,
  type MagpieCards,
} from "@yuki/runtimes";
import {
  SourceFailure,
  SubscriptionUsage,
  type SubscriptionRoute,
} from "../src/subscription";
import {
  subscriptionReadingOf,
  type SourceAnswer,
} from "../src/subscription/reading";
import {
  CLAUDE,
  registryOf,
  section,
  until,
  World,
  type Runtime,
} from "./world";

type AccountUsageSnapshot = Awaited<
  ReturnType<NonNullable<Runtime["accountUsage"]>>
>;
type AccountUsageWindow = Extract<
  AccountUsageSnapshot,
  { readonly kind: "available" }
>["windows"][number];

const NOW = Date.parse("2026-11-20T10:00:00.000Z");
const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;

function snapshotOf(
  windows: AccountUsageWindow[],
  extra: { plan?: string; rateLimited?: boolean; email?: string } = {},
): AccountUsageSnapshot {
  return {
    kind: "available",
    rateLimited: extra.rateLimited ?? false,
    windows,
    ...(extra.plan === undefined ? {} : { plan: extra.plan }),
    ...(extra.email === undefined ? {} : { email: extra.email }),
  };
}

function available(
  windows: AccountUsageWindow[],
  extra: { plan?: string; rateLimited?: boolean; email?: string } = {},
): SourceAnswer {
  return { kind: "snapshot", snapshot: snapshotOf(windows, extra) };
}

/** A window as a runtime reports it: what part is spent, over how long, resetting when. */
function window(
  label: string,
  usedRatio: number,
  options: {
    id?: string;
    durationMs?: number;
    name?: string;
    scope?: AccountUsageWindow["scope"];
    resetsAt?: string;
  } = {},
): AccountUsageWindow {
  const base = { label, usedRatio };
  const withId = options.id === undefined ? base : { ...base, id: options.id };
  const withDuration =
    options.durationMs === undefined
      ? withId
      : { ...withId, durationMs: options.durationMs };
  const withScope =
    options.scope === undefined
      ? withDuration
      : { ...withDuration, scope: options.scope };
  if (options.resetsAt === undefined) {
    return withScope;
  }
  return {
    ...withScope,
    resetsAt: options.resetsAt as NonNullable<AccountUsageWindow["resetsAt"]>,
  };
}

/**
 * Antigravity's answer, as `agy -p /usage` is projected: two groups of models, each with a 5-hour
 * and a weekly window. The runtime names the group in the pool and again in each window's label,
 * which is the shape a page has to draw.
 */
const ANTIGRAVITY = available(
  [
    window("Gemini Models · Weekly Limit", 0.42, {
      id: "gemini-weekly",
      durationMs: WEEK,
      scope: { kind: "models", name: "Gemini Models" },
      resetsAt: "2026-11-24T00:00:00.000Z",
    }),
    window("Gemini Models · Five Hour Limit", 0, {
      id: "gemini-5h",
      durationMs: 5 * HOUR,
      scope: { kind: "models", name: "Gemini Models" },
    }),
    window("Claude and GPT models · Weekly Limit", 0.8, {
      id: "3p-weekly",
      durationMs: WEEK,
      scope: { kind: "models", name: "Claude and GPT models" },
    }),
    window("Claude and GPT models · Five Hour Limit", 0.1, {
      id: "3p-5h",
      durationMs: 5 * HOUR,
      scope: { kind: "models", name: "Claude and GPT models" },
    }),
  ],
  { plan: "ultra", email: "someone@example.invalid" },
);

function routeOf(
  answers: Partial<
    Record<SubscriptionSource, AccountRead | (() => Promise<AccountRead>)>
  >,
  machines: readonly string[] = ["this-machine"],
): {
  route: SubscriptionRoute;
  asks: { machineId: string; source: SubscriptionSource }[];
} {
  const asks: { machineId: string; source: SubscriptionSource }[] = [];
  return {
    asks,
    route: {
      machines: () => machines,
      read: async (machineId, source) => {
        asks.push({ machineId, source });
        const answer = answers[source];
        if (answer === undefined) {
          return { kind: "no_reader" };
        }
        return typeof answer === "function" ? answer() : answer;
      },
    },
  };
}

function readingOf(
  machine: SubscriptionMachine,
  source: SubscriptionSource,
): SubscriptionReading {
  const reading = machine.readings.find((one) => one.source === source);
  if (reading === undefined) {
    throw new Error(`no reading for ${source}`);
  }
  return reading;
}

describe("a runtime's allowance, as the target states it", () => {
  it("keeps Antigravity's two pools apart, shortest window first, and a real 0 is a reading", () => {
    const reading = subscriptionReadingOf("antigravity", ANTIGRAVITY, NOW);
    expect(reading).toMatchObject({
      source: "antigravity",
      status: "ok",
      sampledAt: NOW,
      readAt: NOW,
      plan: "ultra",
      rateLimited: false,
    });
    expect(reading.pools.map((pool) => pool.id)).toEqual([
      "models:Gemini Models",
      "models:Claude and GPT models",
    ]);
    const [gemini, thirdParty] = reading.pools;
    expect(gemini).toMatchObject({
      name: "Gemini Models",
      scope: "models",
      windows: [
        { id: "gemini-5h", usedRatio: 0, durationMs: 5 * HOUR },
        {
          id: "gemini-weekly",
          usedRatio: 0.42,
          durationMs: WEEK,
          resetsAt: Date.parse("2026-11-24T00:00:00.000Z"),
        },
      ],
    });
    // The 5-hour window nobody spent anything in is a reading of 0, not an absent window.
    expect(gemini?.windows[0]?.usedRatio).toBe(0);
    expect(thirdParty?.windows.map((one) => one.id)).toEqual([
      "3p-5h",
      "3p-weekly",
    ]);
  });

  it("groups windows by what the runtime ties them to, and names its keys stably", () => {
    const windows = [
      window("Current session", 0.25, {
        id: "five_hour",
        durationMs: 5 * HOUR,
        scope: { kind: "account" },
      }),
      window("Current week (all models)", 0.5, {
        id: "seven_day",
        durationMs: WEEK,
        scope: { kind: "account" },
      }),
      window("Current week (Opus)", 1, {
        id: "seven_day_opus",
        durationMs: WEEK,
        scope: { kind: "model", name: "Opus" },
      }),
      // A window the runtime gave without saying what it belongs to: not the account's.
      window("Current week (OAuth apps)", 0.1, {
        id: "seven_day_oauth_apps",
        durationMs: WEEK,
      }),
      // A window whose length the runtime did not name, keyed by the runtime's own id.
      window("Extra usage", 0.6, {
        id: "extra_usage",
        scope: { kind: "account" },
      }),
    ];
    const reading = subscriptionReadingOf("claude", available(windows), NOW);
    expect(reading.pools.map((pool) => pool.id)).toEqual([
      "account",
      "model:Opus",
      "unknown",
    ]);
    const account = reading.pools[0];
    // Shortest first, and a window of unknown length last.
    expect(account?.windows.map((one) => one.id)).toEqual([
      "five_hour",
      "seven_day",
      "extra_usage",
    ]);
    expect(reading.pools[1]?.windows[0]).toMatchObject({ usedRatio: 1 });
  });

  it("says why there is no reading, and never as a 0", () => {
    const unavailable = (read: SourceAnswer, reason: string) => {
      expect(subscriptionReadingOf("codex", read, NOW)).toEqual({
        source: "codex",
        status: "unavailable",
        pools: [],
        readAt: NOW,
        rateLimited: false,
        reason,
      });
    };
    unavailable({ kind: "not_installed" }, "not_installed");
    unavailable({ kind: "no_reader" }, "usage_unsupported");
    unavailable(
      {
        kind: "snapshot",
        snapshot: { kind: "reauth_required", reason: "not_authenticated" },
      },
      "not_signed_in",
    );
    unavailable(
      {
        kind: "snapshot",
        snapshot: { kind: "reauth_required", reason: "credentials_missing" },
      },
      "credentials_missing",
    );
    unavailable(
      {
        kind: "snapshot",
        snapshot: { kind: "reauth_required", reason: "credentials_rejected" },
      },
      "credentials_rejected",
    );
    unavailable(
      {
        kind: "snapshot",
        snapshot: { kind: "unavailable", reason: "access_token_expired" },
      },
      "credentials_expired",
    );
    // Signed in with a key, which bills another way: there is no plan allowance to report.
    unavailable(
      {
        kind: "snapshot",
        snapshot: { kind: "unsupported", reason: "unsupported_auth_mode" },
      },
      "no_subscription",
    );
    unavailable(
      {
        kind: "snapshot",
        snapshot: { kind: "unsupported", reason: "version_unsupported" },
      },
      "usage_unsupported",
    );
    // It answered and named no window at all.
    unavailable(available([]), "usage_unsupported");
  });
});

describe("the cache a machine's readings are kept in", () => {
  it("has asked nothing before it is asked, and that is not a reading of 0", () => {
    const { route } = routeOf({});
    const machines = new SubscriptionUsage(route, {
      now: () => NOW,
    }).machines();
    expect(machines).toHaveLength(1);
    expect(machines[0]?.readings.map((one) => one.status)).toEqual([
      "idle",
      "idle",
      "idle",
      "idle",
      "idle",
    ]);
    expect(machines[0]?.readings.every((one) => one.pools.length === 0)).toBe(
      true,
    );
  });

  it("keeps a reading for its time, and a forced one crosses that but not the floor", async () => {
    let now = NOW;
    const { route, asks } = routeOf({
      antigravity: ANTIGRAVITY,
      claude: available([]),
    });
    const usage = new SubscriptionUsage(route, { now: () => now });

    await usage.refresh({ machineId: "this-machine", source: "antigravity" });
    expect(asks).toHaveLength(1);
    // Inside the time a reading stands: answered from the cache, asking nothing.
    now += 60_000;
    const kept = await usage.refresh({
      machineId: "this-machine",
      source: "antigravity",
    });
    expect(asks).toHaveLength(1);
    expect(readingOf(kept, "antigravity").sampledAt).toBe(NOW);

    // A person's click crosses that, and stops at the floor between two asks.
    now += 1000;
    await usage.refresh({
      machineId: "this-machine",
      source: "antigravity",
      force: true,
    });
    expect(asks).toHaveLength(2);
    now += 1000;
    await usage.refresh({
      machineId: "this-machine",
      source: "antigravity",
      force: true,
    });
    expect(asks).toHaveLength(2);

    // Past the floor, a forced ask reads again.
    now += 60_000;
    const again = await usage.refresh({
      machineId: "this-machine",
      source: "antigravity",
      force: true,
    });
    expect(asks).toHaveLength(3);
    expect(readingOf(again, "antigravity").sampledAt).toBe(now);
  });

  it("polls every ten minutes even after failure and recovers each source independently", async () => {
    let now = NOW;
    const answers: AccountRead[] = [
      available([window("Weekly", 0)]),
      { kind: "failed", reason: "timeout" },
      available([]),
      available([window("Weekly", 1)]),
    ];
    const { route, asks } = routeOf({
      claude: async () => answers.shift() ?? { kind: "no_reader" },
      cursor: async () => available([window("Cycle", (now - NOW) / HOUR)]),
      codex: { kind: "failed", reason: "provider_error" },
    });
    const usage = new SubscriptionUsage(route, { now: () => now });
    const refresh = () => usage.refresh({ machineId: "this-machine" });
    const first = await refresh();
    expect(readingOf(first, "codex")).toMatchObject({
      status: "error",
      pools: [],
    });
    expect(readingOf(first, "claude").pools[0]?.windows[0]?.usedRatio).toBe(0);
    let view = first;
    for (const minutes of [5, 10, 15, 20, 25, 30]) {
      now = NOW + minutes * 60_000;
      view = await refresh();
      const polls = Math.floor(minutes / 10);
      expect(asks).toHaveLength(5 * (polls + 1));
      expect(readingOf(view, "cursor").sampledAt).toBe(NOW + polls * 600_000);
      if (polls === 1 || polls === 2) {
        expect(readingOf(view, "claude")).toMatchObject({
          status: "error",
          reason: polls === 1 ? "timeout" : "unreadable",
          sampledAt: NOW,
          readAt: NOW + polls * 600_000,
          pools: readingOf(first, "claude").pools,
        });
      }
    }
    expect(readingOf(view, "claude")).toMatchObject({
      status: "ok",
      sampledAt: now,
      pools: [{ windows: [{ usedRatio: 1 }] }],
    });
  });

  it("keeps the selector of a default account on the host and falls back when the card disappears", async () => {
    const { route, asks } = routeOf({
      cursor: available([window("Plan", 0.24)]),
    });
    const reads: (string | undefined)[] = [];
    route.magpie = {
      enabled: () => true,
      set: () => {},
      read: async (_machine, _on, id) => {
        reads.push(id);
        return id === undefined
          ? {
              cursor: {
                cardId: "private-selector",
                sampledAt: NOW,
                windows: [window("Plan", 0.6)],
              },
            }
          : {};
      },
    };
    const usage = new SubscriptionUsage(route, { now: () => NOW });
    const args = { machineId: "this-machine", source: "cursor" } as const;
    const first = await usage.refresh(args);
    expect(readingOf(first, "cursor").viaMagpie).toBe(true);
    expect(JSON.stringify(first)).not.toContain("private-selector");
    expect(asks).toEqual([]);
    const next = await usage.refresh({ ...args, force: true });
    expect(reads).toEqual([undefined, "private-selector"]);
    expect(asks).toEqual([args]);
    expect(readingOf(next, "cursor").pools[0]?.windows[0]?.usedRatio).toBe(
      0.24,
    );
    expect(readingOf(next, "cursor").viaMagpie).toBeUndefined();
  });

  it("retains only the requested saved card on failed fallback and drops it at sign-out", async () => {
    let now = NOW;
    const { route, asks } = routeOf({
      claude: async () =>
        now < NOW + 1_200_000
          ? { kind: "failed", reason: "timeout" }
          : { kind: "snapshot", snapshot: { kind: "reauth_required" } },
    });
    const card = { sampledAt: NOW - 1000, windows: [window("Weekly", 0.6)] };
    route.magpie = {
      enabled: () => true,
      set: () => {},
      read: async () => {
        if (now === NOW) {
          return { claude: card, codex: card };
        }
        if (now > NOW + 1_200_000) {
          const old = { ...card, sampledAt: NOW + 1_199_000 };
          return { claude: old, codex: old };
        }
        return {};
      },
    };
    const usage = new SubscriptionUsage(route, { now: () => now });
    const args = { machineId: "this-machine", source: "claude" } as const;
    const first = await usage.refresh({ machineId: args.machineId });
    asks.length = 0;
    for (const elapsed of [600_000, 660_000]) {
      now = NOW + elapsed;
      const view = await usage.refresh({ ...args, force: true });
      expect(readingOf(view, "claude")).toMatchObject({
        viaMagpie: true,
        status: "error",
        reason: "timeout",
        sampledAt: card.sampledAt,
        readAt: now,
        pools: readingOf(first, "claude").pools,
      });
      expect(readingOf(view, "codex")).toEqual(readingOf(first, "codex"));
    }
    expect(asks.map((ask) => ask.source)).toEqual(["claude", "claude"]);
    now = NOW + 1_200_000;
    const out = await usage.refresh({ ...args, force: true });
    expect(readingOf(out, "claude")).toMatchObject({
      status: "unavailable",
      pools: [],
    });
    usage.invalidate(args.machineId, "codex");
    expect(
      usage.machines()[0]?.readings.find((r) => r.source === "codex"),
    ).toMatchObject({
      status: "idle",
      pools: [],
    });
    now += 60_000;
    const restoredFile = await usage.refresh({
      machineId: args.machineId,
      force: true,
    });
    for (const source of ["claude", "codex"] as const) {
      expect(readingOf(restoredFile, source).pools).toEqual([]);
    }
  });

  it("keeps the saved cards it had when the machine says it could not read them, says so, and reads again at the next refresh", async () => {
    let now = NOW;
    const { route } = routeOf({ claude: available([window("Weekly", 0.9)]) });
    const card = { sampledAt: NOW - 1000, windows: [window("Weekly", 0.2)] };
    let answer: MagpieCards | { unread: true } | null = { unread: true };
    route.magpie = {
      enabled: () => true,
      set: () => {},
      read: async () => answer,
    };
    const usage = new SubscriptionUsage(route, { now: () => now });
    const args = { machineId: "this-machine" } as const;
    // The first reading could not be made: said so, and not taken for Magpie not being there.
    // Nor kept: the next refresh reads again.
    expect(await usage.refresh(args)).toMatchObject({
      magpieDetected: false,
      magpieUnread: true,
    });
    answer = { claude: card };
    const read = await usage.refresh(args);
    expect(read).toMatchObject({ magpieDetected: true });
    expect(read.magpieUnread).toBeUndefined();
    expect(readingOf(read, "claude")).toMatchObject({
      viaMagpie: true,
      status: "ok",
    });
    // Then not again: what was read stands, that is said, and the next refresh reads.
    now = NOW + 20 * 60_000;
    answer = { unread: true };
    const unread = await usage.refresh(args);
    expect(unread).toMatchObject({ magpieDetected: true, magpieUnread: true });
    expect(readingOf(unread, "claude")).toEqual(readingOf(read, "claude"));
    now += 1000;
    answer = { claude: card };
    const again = await usage.refresh(args);
    expect(again.magpieUnread).toBeUndefined();
    expect(readingOf(again, "claude").readAt).toBe(now);

    // A machine that cannot be asked at all is not one that said it could not read: what was
    // read stands unsaid, and that too is not kept.
    route.magpie.read = async () => {
      throw new Error("the machine is not connected");
    };
    now += 20 * 60_000;
    const away = await usage.refresh(args);
    expect(away.magpieUnread).toBeUndefined();
    expect(readingOf(away, "claude")).toEqual(readingOf(again, "claude"));
    route.magpie.read = async () => null;
    now += 1000;
    expect((await usage.refresh(args)).magpieDetected).toBe(false);
  });

  it("drops the Vibe budget when a different sign-in fails its first read", async () => {
    let now = NOW;
    const { route } = routeOf({
      vibe: async () =>
        now === NOW
          ? available([window("Vibe Code", 0.36)])
          : { kind: "failed", reason: "timeout", discardPrevious: true },
    });
    const usage = new SubscriptionUsage(route, { now: () => now });
    const args = { machineId: "this-machine", source: "vibe" } as const;
    expect(readingOf(await usage.refresh(args), "vibe").sampledAt).toBe(NOW);
    now += 600_000;
    const reading = readingOf(await usage.refresh(args), "vibe");
    expect(reading.pools).toEqual([]);
    expect(reading.sampledAt).toBeUndefined();
  });

  it("asks one source once while it is being asked, however many ask", async () => {
    let release: (read: AccountRead) => void = () => undefined;
    const pending = new Promise<AccountRead>((resolve) => {
      release = resolve;
    });
    const { route, asks } = routeOf({ cursor: () => pending });
    const usage = new SubscriptionUsage(route, { now: () => NOW });
    const first = usage.refresh({
      machineId: "this-machine",
      source: "cursor",
      force: true,
    });
    const second = usage.refresh({
      machineId: "this-machine",
      source: "cursor",
      force: true,
    });
    release(available([]));
    await Promise.all([first, second]);
    expect(asks).toHaveLength(1);
  });

  it("discards in-flight readings when the machine's account changes", async () => {
    let release!: (value: AccountRead) => void;
    const old = new Promise<AccountRead>((resolve) => {
      release = resolve;
    });
    let first = true;
    const { route } = routeOf({
      codex: () => {
        if (first) {
          first = false;
          return old;
        }
        return Promise.resolve(available([window("Weekly", 0.1)]));
      },
    });
    const usage = new SubscriptionUsage(route);
    const args = { machineId: "this-machine", source: "codex" } as const;
    const pending = usage.refresh(args);
    await until(() => !first, "old account read to begin");
    usage.invalidate(args.machineId, args.source);
    await usage.refresh(args);
    release(available([window("Weekly", 0.9)]));
    await pending;
    const current = expectPresent(usage.machines()[0]);
    expect(readingOf(current, "codex").pools[0]?.windows[0]?.usedRatio).toBe(
      0.1,
    );
  });

  it("invalidating a profile drops its pending reading and keeps the machine card", async () => {
    const args = { machineId: "this-machine", source: "codex" } as const;
    const profile = { ...args, profileId: "work" };
    const pending = Promise.withResolvers<AccountRead>();
    const { route, asks } = routeOf({ codex: () => pending.promise });
    route.profiles = () => [{ id: "work", source: "codex", label: "Work" }];
    route.magpie = {
      enabled: () => true,
      set: () => {},
      read: async () => ({
        codex: { sampledAt: NOW - 1, windows: [window("Weekly", 0.3)] },
      }),
    };
    const usage = new SubscriptionUsage(route, { now: () => NOW });
    const machine = await usage.refresh(args);
    const previous = usage.refresh(profile);
    expect(asks).toHaveLength(1);
    usage.invalidate(profile.machineId, profile.source, profile.profileId);
    pending.resolve(available([window("Weekly", 0.9)]));
    const after = await previous;
    expect(after.profileReadings).toMatchObject([
      { profileId: "work", status: "idle", pools: [] },
    ]);
    expect(readingOf(after, "codex")).toEqual(readingOf(machine, "codex"));
    expect(readingOf(after, "codex").viaMagpie).toBe(true);
  });

  it("keeps each machine's readings to that machine", async () => {
    const { route, asks } = routeOf(
      {
        antigravity: ANTIGRAVITY,
        claude: { kind: "not_installed" },
      },
      ["here", "elsewhere"],
    );
    const usage = new SubscriptionUsage(route, { now: () => NOW });
    await usage.refresh({ machineId: "here", source: "antigravity" });
    const machines = usage.machines();
    expect(machines.map((one) => one.machineId)).toEqual(["here", "elsewhere"]);
    expect(readingOf(expectPresent(machines[0]), "antigravity").status).toBe(
      "ok",
    );
    // The other machine was not asked, and is not shown this one's allowance.
    expect(readingOf(expectPresent(machines[1]), "antigravity").status).toBe(
      "idle",
    );
    expect(asks.every((ask) => ask.machineId === "here")).toBe(true);

    await usage.refresh({ machineId: "elsewhere" });
    const [localMachine, otherMachine] = usage.machines();
    expect(readingOf(expectPresent(otherMachine), "claude").status).toBe(
      "unavailable",
    );
    expect(readingOf(expectPresent(localMachine), "claude").status).toBe(
      "idle",
    );
  });

  it("keeps the reading it had when an ask fails, and says how old it is", async () => {
    let now = NOW;
    let fail = false;
    const { route } = routeOf({
      codex: async () => {
        if (fail) {
          throw new SourceFailure("rate_limited");
        }
        return available(
          [window("Weekly", 0.3, { id: "codex-weekly", durationMs: WEEK })],
          { plan: "pro" },
        );
      },
    });
    const usage = new SubscriptionUsage(route, { now: () => now });
    await usage.refresh({ machineId: "this-machine", source: "codex" });
    now += 10 * 60_000;
    fail = true;
    const failed = await usage.refresh({
      machineId: "this-machine",
      source: "codex",
      force: true,
    });
    expect(readingOf(failed, "codex")).toMatchObject({
      status: "error",
      reason: "rate_limited",
      // The pools stand, and the sampled time says how old they are.
      sampledAt: NOW,
      readAt: now,
      plan: "pro",
    });
    expect(readingOf(failed, "codex").pools).toHaveLength(1);
    // Why it stopped moving is a code; nothing the vendor said crosses the wire.
    expect(JSON.stringify(failed)).not.toContain("secret-value");
    now += 60_000;
    const again = await usage.refresh({
      machineId: "this-machine",
      source: "codex",
      force: true,
    });
    expect(readingOf(again, "codex")).toMatchObject({
      status: "error",
      sampledAt: NOW,
      pools: readingOf(failed, "codex").pools,
    });
  });

  it("names no runtime's own words when an ask fails in a way it did not classify", async () => {
    const { route } = routeOf({
      cursor: async () => {
        throw new Error("WorkosCursorSessionToken=secret-value rejected");
      },
    });
    const usage = new SubscriptionUsage(route, { now: () => NOW });
    const reading = readingOf(
      await usage.refresh({ machineId: "this-machine", source: "cursor" }),
      "cursor",
    );
    expect(reading).toMatchObject({
      status: "error",
      reason: "provider_error",
    });
    expect(JSON.stringify(reading)).not.toContain("secret-value");
  });

  it("keeps nothing of a source there is nothing to read on", async () => {
    let now = NOW;
    let signedIn = true;
    const { route } = routeOf({
      claude: async () =>
        signedIn
          ? available([
              window("Current session", 0.2, {
                id: "five_hour",
                durationMs: 5 * HOUR,
                scope: { kind: "account" },
              }),
            ])
          : {
              kind: "snapshot",
              snapshot: {
                kind: "reauth_required",
                reason: "not_authenticated",
              },
            },
    });
    const usage = new SubscriptionUsage(route, { now: () => now });
    expect(
      readingOf(
        await usage.refresh({ machineId: "this-machine", source: "claude" }),
        "claude",
      ).status,
    ).toBe("ok");
    now += 10 * 60_000;
    signedIn = false;
    expect(
      readingOf(
        await usage.refresh({
          machineId: "this-machine",
          source: "claude",
          force: true,
        }),
        "claude",
      ),
    ).toEqual({
      source: "claude",
      status: "unavailable",
      pools: [],
      readAt: now,
      rateLimited: false,
      reason: "not_signed_in",
    });
  });

  it("answers timeout for an ask that never comes back", async () => {
    const { route } = routeOf({
      cursor: async () => new Promise<AccountRead>(() => {}),
    });
    const usage = new SubscriptionUsage(route, {
      now: () => NOW,
      timeoutMs: 10,
    });
    const reading = readingOf(
      await usage.refresh({ machineId: "this-machine", source: "cursor" }),
      "cursor",
    );
    expect(reading).toMatchObject({ status: "error", reason: "timeout" });
  });

  it("refuses a machine this host does not have", async () => {
    const { route } = routeOf({}, ["this-machine"]);
    const usage = new SubscriptionUsage(route, { now: () => NOW });
    await expect(usage.refresh({ machineId: "elsewhere" })).rejects.toThrow(
      /No such machine/u,
    );
  });
});

describe("the subscription target on the wire", () => {
  /** Claude Code, whose own reader answers a plan of two account windows. */
  const claude: Runtime = {
    ...CLAUDE,
    installation: async () => ({
      kind: "available",
      via: "executable",
      command: "/usr/local/bin/claude",
      version: "2.1.300",
    }),
    accountUsage: async () =>
      snapshotOf(
        [
          window("Current session", 0.25, {
            id: "five_hour",
            durationMs: 5 * HOUR,
            scope: { kind: "account" },
            resetsAt: "2026-11-20T13:30:00.000Z",
          }),
          window("Current week (all models)", 0.4, {
            id: "seven_day",
            durationMs: WEEK,
            scope: { kind: "account" },
          }),
        ],
        { plan: "max" },
      ),
  };

  it("strips identities before the remote daemon sends its reply", async () => {
    const email = "hidden@example.invalid";
    for (const snapshot of [
      snapshotOf([window("Weekly", 0.5)], { email, plan: email }),
      { kind: "reauth_required", lastAccount: { email } } as const,
    ]) {
      const reply = await accountUsageOf(
        { ...claude, accountUsage: async () => snapshot },
        { timeoutMs: 1000 },
      );
      expect(reply.kind).toBe("snapshot");
      expect(JSON.stringify(reply)).not.toContain(email);
    }
  });

  it("publishes every source of the machine, and answers what was asked of it", async () => {
    const world = await World.start({
      runtimes: registryOf(claude),
      now: () => NOW,
      timer: false,
      taskRuns: false,
    });
    try {
      world.client.wire.subscribe("subscription");
      await until(
        () =>
          section<SubscriptionMachine[]>(
            world.client,
            "subscription",
            "list",
          ) !== undefined,
        "the subscription target to be published",
      );
      const machines =
        section<SubscriptionMachine[]>(world.client, "subscription", "list") ??
        [];
      expect(machines).toHaveLength(1);
      // Nothing has been asked yet: five sources, and none of them a reading of 0.
      expect(machines[0]?.readings.map((one) => one.status)).toEqual([
        "idle",
        "idle",
        "idle",
        "idle",
        "idle",
      ]);

      const machineId = expectPresent(machines[0]).machineId;
      const asked = await world.call<SubscriptionMachine>(
        "subscription",
        "refresh",
        {
          machineId,
        },
      );
      const claudeReading = readingOf(asked, "claude");
      expect(claudeReading).toMatchObject({
        status: "ok",
        sampledAt: NOW,
        plan: "max",
      });
      expect(claudeReading.pools.map((pool) => pool.id)).toEqual(["account"]);
      expect(claudeReading.pools[0]?.windows.map((one) => one.id)).toEqual([
        "five_hour",
        "seven_day",
      ]);
      // The other four are not offered by this host's registry: nothing to ask, not nothing used.
      for (const source of [
        "antigravity",
        "cursor",
        "codex",
        "vibe",
      ] as const) {
        expect(readingOf(asked, source)).toMatchObject({
          status: "unavailable",
          reason: "usage_unsupported",
        });
      }

      // And what it answered is what the target now publishes.
      const published =
        section<SubscriptionMachine[]>(world.client, "subscription", "list") ??
        [];
      expect(readingOf(expectPresent(published[0]), "claude").status).toBe(
        "ok",
      );
    } finally {
      world.client.close();
      await world.host.stop();
    }
  });

  it("refuses a source it does not have", async () => {
    const world = await World.start({
      runtimes: registryOf(claude),
      now: () => NOW,
      timer: false,
      taskRuns: false,
    });
    try {
      const machines =
        section<MachineView[]>(world.client, "machines", "list") ?? [];
      await world
        .call("subscription", "refresh", {
          machineId: expectPresent(machines[0]).id,
          source: "gemini",
        })
        .then(
          () => {
            throw new Error("a source it does not have was accepted");
          },
          (error: unknown) => {
            expect(String(error)).toMatch(/No such subscription source/u);
          },
        );
    } finally {
      world.client.close();
      await world.host.stop();
    }
  });
});

it("refreshes one discovered card without polling native readers and keeps account boundaries", async () => {
  const { route, asks } = routeOf({
    cursor: available([window("Plan", 0.24)]),
  });
  const reads: (string | undefined)[] = [];
  let now = NOW;
  route.magpie = {
    enabled: () => true,
    set: () => {},
    read: async (_machine, _on, id) => {
      reads.push(id);
      return {
        accounts: ["first", "second"].map((cardId) => ({
          cardId,
          label: cardId,
          sampledAt: now,
          windows: [window("weekly", cardId === id ? 0.6 : 0.3)],
        })),
      };
    },
  };
  const usage = new SubscriptionUsage(route, { now: () => now });
  const machineId = "this-machine";
  const before = await usage.refresh({ machineId });
  expect(readingOf(before, "cursor").pools[0]?.windows[0]?.usedRatio).toBe(
    0.24,
  );
  asks.length = 0;
  now += 1000;
  const args = {
    machineId,
    source: "magpie",
    profileId: "second",
    force: true,
  } as const;
  const [after] = await Promise.all([usage.refresh(args), usage.refresh(args)]);
  expect(after.profileReadings).toMatchObject([
    {
      source: "magpie",
      profileId: "first",
      profileLabel: "first",
      pools: [{ windows: [{ usedRatio: 0.3 }] }],
    },
    { profileId: "second", pools: [{ windows: [{ usedRatio: 0.6 }] }] },
  ]);
  await expect(
    usage.refresh({ machineId, source: "magpie", force: true }),
  ).rejects.toThrow();
  await expect(
    usage.refresh({ ...args, profileId: "invalid" }),
  ).rejects.toThrow();
  expect(asks).toEqual([]);
  expect(reads).toEqual([undefined, "second"]);
});
