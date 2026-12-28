import type {
  SubscriptionMachine,
  SubscriptionPool,
} from "@yuki/client-contracts";

export function allowances(
  machineId: string,
  magpie: boolean,
  updated: boolean,
): SubscriptionMachine {
  const now = Date.now();
  const pool = (
    name: string,
    used: number,
    week?: number,
  ): SubscriptionPool => ({
    id: name || "account",
    name,
    scope: name ? "models" : "account",
    windows: (week === undefined
      ? [[used, 720]]
      : [
          [used, 5],
          [week, 168],
        ]
    ).map(([percent, hours]) => ({
      id: String(hours),
      label: name,
      usedRatio: percent / 100,
      durationMs: hours * 3_600_000,
      resetsAt: now + hours * 1_800_000,
    })),
  });
  const common = { readAt: now, sampledAt: now, rateLimited: false };
  return {
    machineId,
    magpieDetected: true,
    useMagpie: magpie,
    readings: [
      {
        ...common,
        source: "antigravity",
        status: "ok",
        pools: [
          pool("Gemini Models", 0, updated ? 45 : 42),
          pool("Claude and GPT models", 0, 0),
        ],
      },
      {
        ...common,
        source: "cursor",
        status: "ok",
        pools: [pool("Cursor Models", 17), pool("Other Models", 3)],
      },
      {
        rateLimited: false,
        readAt: now,
        source: "codex",
        status: "error",
        reason: "timeout",
        pools: [],
      },
      {
        ...common,
        source: "claude",
        status: "ok",
        viaMagpie: magpie,
        pools: [pool("", 12, 28)],
      },
      {
        ...common,
        source: "vibe",
        status: "ok",
        pools: [pool("", updated ? 39 : 36)],
      },
    ],
  };
}

export function magpieAccounts(
  machineId: string,
  refreshed: boolean,
): SubscriptionMachine {
  const secondWeek = refreshed ? 0.77 : 0.62;
  return {
    machineId,
    useMagpie: true,
    magpieDetected: true,
    readings: [],
    profileReadings: ["a", "b"].map((id, i) => ({
      source: "magpie",
      profileId: id,
      profileLabel: `GLM · ${i + 1}`,
      status: "ok",
      viaMagpie: true,
      rateLimited: false,
      sampledAt: Date.now(),
      readAt: Date.now(),
      pools: [
        {
          scope: "account",
          id: "account",
          windows: [
            {
              id: "short",
              label: "5 hours",
              durationMs: 18_000_000,
              usedRatio: 0.09,
            },
            {
              id: "week",
              label: "7 days",
              durationMs: 604_800_000,
              usedRatio: i === 0 ? 0.51 : secondWeek,
            },
          ],
        },
      ],
    })),
  };
}
