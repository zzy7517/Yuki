import type {
  CustomModelPrice,
  UsageHourBucket,
  UsagePricingStatus,
} from "@eta/client-contracts";
import { mount, signal, View, windowSize } from "nsh";
import type { Layout } from "../../src/components";
import { Screen } from "../../src/components";

function layoutOf(width: number): Layout {
  return width >= 1200 ? "desktop" : width >= 600 ? "tablet" : "phone";
}
import { UsageSettings } from "../../src/pages/settings/usage";
import { createHost, Host } from "../../src/services/host";

const now = Date.now();
const hourFloor = (ms: number) => Math.floor(ms / 3_600_000) * 3_600_000;

function bucket(
  hoursAgo: number,
  overrides: Partial<UsageHourBucket>,
): UsageHourBucket {
  return {
    hour: hourFloor(now - hoursAgo * 3_600_000),
    agentId: "ada",
    provider: "claude",
    model: "claude-opus-5",
    requests: 2,
    failed: 0,
    input: 20_000,
    output: 5_000,
    cacheRead: 75_000,
    cacheWrite: 10_000,
    cacheWrite1h: 4_000,
    reasoning: 0,
    total: 110_000,
    cacheReportedRequests: 2,
    cacheReportedPrompt: 105_000,
    cacheReportedRead: 75_000,
    cost: 0.35,
    providerCost: 0,
    unpriced: 0,
    unpricedTokens: 0,
    cacheSavings: 0.25,
    ...overrides,
  };
}

const initialHourly: UsageHourBucket[] = [
  // Today: Ada on claude-opus-5 (110k total, 35k without cache reads, $0.35)
  bucket(0, {}),
  // 2 days ago: Bo on glm-5.4 + an unpriced custom model
  bucket(48, {
    agentId: "bo",
    provider: "zhipuai",
    model: "glm-5.4",
    requests: 3,
    input: 30_000,
    output: 10_000,
    cacheRead: 60_000,
    cacheWrite: 0,
    cacheWrite1h: 0,
    total: 100_000,
    cacheReportedRequests: 3,
    cacheReportedPrompt: 90_000,
    cacheReportedRead: 60_000,
    cost: 0.12,
    cacheSavings: 0.05,
  }),
  bucket(49, {
    agentId: "bo",
    provider: "custom",
    model: "local-ft-model",
    requests: 1,
    input: 8_000,
    output: 2_000,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    total: 10_000,
    cacheReportedRequests: 0,
    cacheReportedPrompt: 0,
    cacheReportedRead: 0,
    cost: 0,
    unpriced: 1,
    unpricedTokens: 10_000,
    cacheSavings: 0,
  }),
  // 10 days ago (visible in 14d / 30d, plus prior comparison for 7d!)
  bucket(240, {
    agentId: "ada",
    provider: "claude",
    model: "claude-opus-5",
    requests: 1,
    input: 40_000,
    output: 10_000,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    total: 50_000,
    cacheReportedRequests: 1,
    cacheReportedPrompt: 40_000,
    cacheReportedRead: 0,
    cost: 0.45,
    cacheSavings: 0,
  }),
];

function Fixture() {
  const host = createHost();
  const calls = signal<string[]>([]);
  const customPrices = signal<CustomModelPrice[]>([]);
  const hourly = signal<UsageHourBucket[]>(initialHourly);

  const pushUsage = () => {
    const pricing: UsagePricingStatus = {
      models: 420,
      updatedAt: now,
      customCount: customPrices().length,
    };
    host.state.update((state) => ({
      ...state,
      status: "open",
      targets: {
        ...state.targets,
        agents: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              { id: "ada", name: "Ada" },
              { id: "bo", name: "Bo" },
            ],
          },
        },
        usage: {
          version: 1,
          revisions: {},
          sections: {
            agents: [],
            days: [],
            providers: [],
            models: [],
            routines: [],
            hourly: hourly(),
            since: now - 25 * 86_400_000,
            customPrices: customPrices(),
            pricing,
          },
        },
      },
    }));
  };

  pushUsage();

  host.call = (async (target: string, action: string, args: unknown) => {
    calls.update((prev) => [...prev, `${target}.${action}`]);
    if (target === "usage" && action === "refreshPricing") {
      return { ok: true, models: 425, updatedAt: now };
    }
    if (target === "usage" && action === "setCustomPrice") {
      const a = args as {
        provider?: string;
        model: string;
        input: number;
        output: number;
        cacheRead?: number;
        cacheWrite?: number;
        cacheWrite1h?: number;
      };
      const saved: CustomModelPrice = {
        provider: a.provider ?? "",
        model: a.model,
        input: a.input,
        output: a.output,
        cacheRead: a.cacheRead ?? 0,
        cacheWrite: a.cacheWrite ?? 0,
        cacheWrite1h: a.cacheWrite1h ?? 0,
        updatedAt: now,
      };
      customPrices.set([saved]);
      // Simulate immediate live re-pricing on host
      hourly.update((rows) =>
        rows.map((r) =>
          r.model === a.model
            ? {
                ...r,
                cost: (r.input * a.input + r.output * a.output) / 1e6,
                unpriced: 0,
                unpricedTokens: 0,
              }
            : r,
        ),
      );
      pushUsage();
      return saved;
    }
    return undefined;
  }) as typeof host.call;

  const layout = () => layoutOf(windowSize().width);

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View style={{ flex: 1 }}>
          <UsageSettings phone={layout() === "phone"} />
          <View testID="call-log" />
        </View>
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
