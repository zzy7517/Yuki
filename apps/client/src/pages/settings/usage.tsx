/**
 * Settings › Usage: Lody-inspired local-timezone token & cost analytics dashboard.
 *
 * Driven by the pure zero-UI view model (`src/usage/model.ts`) over host UTC hourly buckets
 * (`usage.hourly`), with graceful fallback for older hosts:
 * - Compact header with time-window caption, host tabs, range capsules (`24h` / `7d` / `14d` /
 *   `30d`), and "Include cache reads" switch.
 * - Two-column watermarked Hero KPI cards (Tokens & Estimated Cost) with rolling digit updates.
 * - Adaptive Activity Card with independent `Tokens / Cost` toggle:
 *   - `24h`: Donut token-mix ring + 24-hour vertical bar heat matrix.
 *   - `7d`: Persistent Donut ring + 7×24 dot bubble matrix.
 *   - `14d` / `30d`: 65-day calendar heatmap (in-window highlighted, out-of-window dimmed).
 *   - Inline single-day drilldown drawer with caret anchor, token-mix bar, and `RankedBars`.
 *   - Bottom Metrics Band with 6px model/agent composition bars and summary statistics.
 * - Native SVG stacked area trend cards (By model / By agent, Top 4 + Other).
 * - Preserves full click-to-filter linkage, `FilterBar`, `UsageRanking`, unpriced banner,
 *   `UsagePriceDialog`, pricing refresh, custom price list, and `MagpieSetting`.
 */
import type { UnpricedModelRow } from "../../usage/model";
import type {
  AgentUsage,
  CustomModelPrice,
  DayUsage,
  ModelUsage,
  ProviderUsage,
  UsagePricingStatus,
} from "@yuki/client-contracts";
import { computed, effect, type JSX, signal, View } from "nsh";

import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import {
  type ActiveFilter,
  Callout,
  Empty,
  FilterBar,
  Segmented,
  Button,
  colors,
  grow,
  Label,
  row,
  SmoothScroll,
  border,
  control,
  space,
  weight,
  ToggleSwitch,
} from "../../ui";

import {
  buildUsageDashboard,
  buildUsageDayDetail,
  modelFilterKey,
  tokens,
  type UsageFilter,
  type UsageMetricKey,
  type UsageRangeKey,
} from "../../usage";
import { MagpieSetting } from "../../app/subscription-bar";
import { holdHostWhile } from "./host-switch";
import { useMachineUsage } from "./machine-usage";
import { UsageActivityCard } from "./usage-activity";
import { UsageHeroCards } from "./usage-hero";
import { type CustomPriceDraft, UsagePriceDialog } from "./usage-price-dialog";
import { UsageRanking } from "./usage-ranking";
import { UsageStackedAreaCard } from "./usage-trend-chart";

const dashboardWidth = 1000;
const compactChartBreakpoint = 640;

function isHeatmapRange(range: UsageRangeKey): boolean {
  return range === "14d" || range === "30d";
}

export function UsageSettings(
  props: { phone?: boolean; machineId?: string; hostTabs?: JSX.Element } = {},
): JSX.Element {
  const host = useHost();
  const c = colors();
  const room = signal(0);
  const compact = (): boolean => room() > 0 && room() < compactChartBreakpoint;
  const phone = (): boolean => props.phone === true;

  const range = signal<UsageRangeKey>("7d");
  const metric = signal<UsageMetricKey>("tokens");
  const includeCacheReads = signal(true);
  const inspectedDay = signal<string | null>(null);
  const selectedCellKey = signal<string | null>(null);
  const caretRatio = signal(0.5);
  const filter = signal<UsageFilter>({});
  const refreshing = signal(false);
  const statusNote = signal<string | undefined>();
  const priceDraft = signal<CustomPriceDraft | null>(null);

  holdHostWhile(() => !!priceDraft());
  follow(() => "usage");
  let previous = props.machineId;
  effect(() => {
    if (previous === props.machineId) {
      return;
    }
    previous = props.machineId;
    inspectedDay.set(null);
    selectedCellKey.set(null);
    filter.set({});
  });

  const hourly = useMachineUsage(() => props.machineId);
  const since = (): number | null | undefined =>
    host.section<number | null>("usage", "since");
  const customPrices = (): CustomModelPrice[] =>
    host.section<CustomModelPrice[]>("usage", "customPrices") ?? [];
  const legacyAgents = (): AgentUsage[] =>
    host.section<AgentUsage[]>("usage", "agents") ?? [];
  const legacyDays = (): DayUsage[] =>
    host.section<DayUsage[]>("usage", "days") ?? [];
  const legacyProviders = (): ProviderUsage[] =>
    host.section<ProviderUsage[]>("usage", "providers") ?? [];
  const legacyModels = (): ModelUsage[] =>
    host.section<ModelUsage[]>("usage", "models") ?? [];
  const pricing = (): UsagePricingStatus | undefined =>
    host.section<UsagePricingStatus>("usage", "pricing");

  const legacyFallback = () =>
    props.machineId !== undefined && props.machineId !== ""
      ? undefined
      : {
          days: legacyDays(),
          agents: legacyAgents(),
          models: legacyModels(),
          providers: legacyProviders(),
        };

  const dashboard = computed(() =>
    buildUsageDashboard({
      hourly: hourly(),
      legacy: legacyFallback(),
      range: range(),
      metric: metric(),
      includeCacheReads: includeCacheReads(),
      selectedDay: null,
      filter: filter(),
      since:
        props.machineId !== undefined && props.machineId !== ""
          ? undefined
          : since(),
      now: Date.now(),
    }),
  );

  const dayDetail = computed(() => {
    const day = inspectedDay();
    if (day === null) {
      return null;
    }
    return buildUsageDayDetail({
      hourly: hourly(),
      legacy: legacyFallback(),
      metric: metric(),
      includeCacheReads: includeCacheReads(),
      filter: filter(),
      day,
    });
  });

  const emptyMessage = (): string => {
    const state = host.state();
    if (state.status !== "open") {
      return uiText("problemOffline");
    }
    if (Object.hasOwn(state.missing, "usage")) {
      return uiText("usageUnavailable");
    }
    if (!Object.hasOwn(state.targets, "usage")) {
      return uiText("usageLoading");
    }
    if (props.machineId !== undefined && props.machineId !== "" && !hourly()) {
      return uiText("usageNoMachineData");
    }
    return uiText(
      props.machineId !== undefined && props.machineId !== ""
        ? "usageNoMachineRecords"
        : "usageEmptyAll",
    );
  };

  const agentName = (agentId: string | null): string => {
    if (agentId === null) {
      return uiText("usageNoAgent");
    }
    return host.agentDisplay(agentId)?.name ?? uiText("taskDeletedAgent");
  };

  // The host knows which catalog aliases and model variants matched a saved price.
  const matchedPrices = computed(() => {
    const prices = customPrices();
    if (!prices.some((price) => price.appliesTo !== undefined)) {
      return null;
    }
    const matches = new Map<string, CustomModelPrice>();
    for (const price of prices) {
      for (const { provider, model } of price.appliesTo ?? []) {
        matches.set(modelFilterKey(provider, model), price);
      }
    }
    return matches;
  });

  const findCustomPrice = (
    provider: string,
    model: string,
  ): CustomModelPrice | undefined => {
    const matches = matchedPrices();
    if (matches !== null) {
      return matches.get(modelFilterKey(provider, model));
    }
    // Older hosts only send the saved keys.
    const p = provider.trim().toLowerCase();
    const m = model.trim().toLowerCase();
    return (
      customPrices().find(
        (item) =>
          item.provider.toLowerCase() === p && item.model.toLowerCase() === m,
      ) ??
      customPrices().find(
        (item) => item.provider === "" && item.model.toLowerCase() === m,
      )
    );
  };

  const onRefreshPricing = async (): Promise<void> => {
    if (refreshing()) {
      return;
    }
    refreshing.set(true);
    statusNote.set(undefined);
    try {
      const res = (await host.call("usage", "refreshPricing", {})) as
        | { ok?: boolean; models?: number }
        | undefined;
      if (res?.ok === true) {
        statusNote.set(
          uiText("usagePricingUpdated", { count: String(res.models ?? 0) }),
        );
      } else {
        statusNote.set(uiText("usagePricingFailed"));
      }
    } catch {
      statusNote.set(uiText("usagePricingFailed"));
    } finally {
      refreshing.set(false);
    }
  };

  const onRangeChange = (next: UsageRangeKey): void => {
    const prev = range();
    range.set(next);
    // Switching 14d <-> 30d shares the same 65-day calendar grid, so keep the open day drawer.
    // Entering or leaving hourly views (24h / 7d) closes it cleanly.
    if (!(isHeatmapRange(prev) && isHeatmapRange(next))) {
      inspectedDay.set(null);
      selectedCellKey.set(null);
    }
  };

  const onSelectHourCell = (
    day: string,
    cellKey: string,
    ratio: number,
  ): void => {
    if (selectedCellKey() === cellKey) {
      inspectedDay.set(null);
      selectedCellKey.set(null);
      return;
    }
    inspectedDay.set(day);
    selectedCellKey.set(cellKey);
    caretRatio.set(ratio);
  };

  const onSelectCalendarDay = (day: string, ratio: number): void => {
    if (inspectedDay() === day) {
      inspectedDay.set(null);
      selectedCellKey.set(null);
      return;
    }
    inspectedDay.set(day);
    selectedCellKey.set(null);
    caretRatio.set(ratio);
  };

  const closeDayDetail = (): void => {
    inspectedDay.set(null);
    selectedCellKey.set(null);
  };

  const toggleAgentFilter = (agentId: string | null): void => {
    filter.update((prev) => ({
      ...prev,
      agentId: prev.agentId === agentId ? undefined : agentId,
    }));
  };

  const toggleModelFilter = (provider: string, model: string): void => {
    const key = modelFilterKey(provider, model);
    filter.update((prev) => ({
      ...prev,
      modelKey: prev.modelKey === key ? undefined : key,
    }));
  };

  const toggleProviderFilter = (provider: string): void => {
    filter.update((prev) => ({
      ...prev,
      provider: prev.provider === provider ? undefined : provider,
    }));
  };

  const activeModelLabel = (): string => {
    const key = filter().modelKey;
    if (key === undefined) {
      return "";
    }
    const idx = key.indexOf("\u0000");
    return idx >= 0 ? key.slice(idx + 1) : key;
  };

  const activeFilters = (): ActiveFilter[] => {
    const items: ActiveFilter[] = [];
    const { agentId, modelKey, provider } = filter();
    if (agentId !== undefined) {
      items.push({
        id: "agent",
        label: uiText("usageFilterAgent", { name: agentName(agentId) }),
        remove: () => {
          filter.update((prev) => ({ ...prev, agentId: undefined }));
        },
      });
    }
    if (modelKey !== undefined) {
      items.push({
        id: "model",
        label: uiText("usageFilterModel", { name: activeModelLabel() }),
        remove: () => {
          filter.update((prev) => ({ ...prev, modelKey: undefined }));
        },
      });
    }
    if (provider !== undefined) {
      items.push({
        id: "provider",
        label: uiText("usageFilterProvider", { name: provider }),
        remove: () => {
          filter.update((prev) => ({ ...prev, provider: undefined }));
        },
      });
    }
    return items;
  };

  const clearAllFilters = (): void => {
    filter.set({});
  };

  const catalogCaption = (): string => {
    const note = statusNote();
    if (note !== undefined) {
      return note;
    }
    const p = pricing();
    if (!p) {
      return "";
    }
    const custom = p.customCount ?? customPrices().length;
    if (custom > 0) {
      return uiText("usagePricingCatalogWithCustom", {
        count: String(p.models),
        custom: String(custom),
      });
    }
    return uiText("usagePricingCatalog", { count: String(p.models) });
  };

  const rangeOptions = () =>
    [
      { value: "today" as const, label: uiText("usageRange24hShort") },
      { value: "7d" as const, label: uiText("usageRange7dShort") },
      { value: "14d" as const, label: uiText("usageRange14dShort") },
      { value: "30d" as const, label: uiText("usageRange30dShort") },
    ] as const;

  const windowCaption = (): string => {
    const labelKey =
      range() === "today"
        ? "usageWindowToday"
        : range() === "7d"
          ? "usageWindow7d"
          : range() === "14d"
            ? "usageWindow14d"
            : "usageWindow30d";
    const span = [dashboard().rangeDays[0], dashboard().rangeDays.at(-1)]
      .filter((d, i, a) => d && a.indexOf(d) === i)
      .join(" – ");
    return span ? `${uiText(labelKey)} · ${span}` : uiText(labelKey);
  };

  const unpricedBannerRows = (): readonly UnpricedModelRow[] =>
    dashboard().unpricedModels.length > 0
      ? dashboard().unpricedModels
      : dashboard().allUnpricedModels;

  return (
    <>
      <SmoothScroll style={grow}>
        <View
          onLayout={({ bounds }) => {
            room.set(bounds.size.width);
          }}
          style={{
            width: "100%",
            maxWidth: dashboardWidth,
            alignSelf: "center",
            padding: space[16],
            gap: space[16],
          }}
        >
          {/* Compact header: title + window caption + host tabs + range capsules & cache toggle */}
          <View
            style={{
              flexDirection: compact() || phone() ? "column" : "row",
              justifyContent: "space-between",
              alignItems: compact() || phone() ? "stretch" : "flex-end",
              gap: space[12],
            }}
          >
            <View
              style={{
                minWidth: 0,
                flex: compact() || phone() ? undefined : 1,
                gap: space[4],
              }}
            >
              <Label variant="title" weight={weight.strong}>
                {uiText("usageOverview")}
              </Label>
              <Label variant="caption" tone="muted">
                {windowCaption()}
              </Label>
            </View>

            <View
              style={{
                ...row,
                alignItems: "center",
                justifyContent:
                  compact() || phone() ? "space-between" : "flex-end",
                flexWrap: "wrap",
                gap: space[12],
                maxWidth: "100%",
              }}
            >
              <Segmented
                options={rangeOptions()}
                value={range()}
                height={control.md}
                subtle
                boldActive
                onChange={onRangeChange}
              />
              <View style={{ ...row, gap: space[8] }}>
                <Label variant="caption" tone="mutedInk">
                  {uiText("usageIncludeCacheReads")}
                </Label>
                <ToggleSwitch
                  compact
                  label={uiText("usageIncludeCacheReads")}
                  checked={includeCacheReads()}
                  onChange={includeCacheReads.set}
                />
              </View>
            </View>
          </View>

          {props.hostTabs}
          <FilterBar
            items={activeFilters()}
            clear={clearAllFilters}
            clearLabel={uiText("usageClearFilters")}
          />

          {/* Empty state when the host has recorded nothing yet */}
          <If
            when={dashboard().hasAnyData}
            else={
              <View style={{ paddingVertical: space[32] }}>
                <Empty title={emptyMessage()} width="narrow" />
              </View>
            }
          >
            <>
              {/* 2-column watermarked Hero KPI cards */}
              <UsageHeroCards dashboard={dashboard()} width={room()} />

              {/* Centerpiece range-adaptive Activity Card */}
              <UsageActivityCard
                dashboard={dashboard()}
                range={range()}
                metric={metric()}
                includeCacheReads={includeCacheReads()}
                width={room()}
                inspectedDay={inspectedDay()}
                selectedCellKey={selectedCellKey()}
                caretRatio={caretRatio()}
                dayDetail={dayDetail()}
                agentName={agentName}
                onMetricChange={metric.set}
                onSelectHourCell={onSelectHourCell}
                onSelectCalendarDay={onSelectCalendarDay}
                onCloseDayDetail={closeDayDetail}
                onToggleModel={toggleModelFilter}
                onToggleAgent={toggleAgentFilter}
              />

              {/* Stacked area trend charts (By Model + By Agent) */}
              <If
                when={dashboard().usingHourly}
                else={
                  <Label variant="caption" tone="muted">
                    {uiText("usageTrendLegacyHint")}
                  </Label>
                }
              >
                <>
                  <UsageStackedAreaCard
                    title={uiText("usageTrendByModel")}
                    trend={dashboard().byModelTrend}
                    metric={metric()}
                    compact={compact()}
                    kind="model"
                    resolveLabel={(s) =>
                      s.isOther ? uiText("usageOtherSeries") : s.label
                    }
                    onSelectSeries={(s) => {
                      if (s.provider !== undefined && s.model !== undefined) {
                        toggleModelFilter(s.provider, s.model);
                      }
                    }}
                  />
                  <UsageStackedAreaCard
                    title={uiText("usageTrendByAgent")}
                    trend={dashboard().byAgentTrend}
                    metric={metric()}
                    compact={compact()}
                    kind="agent"
                    resolveLabel={(s) =>
                      s.isOther
                        ? uiText("usageOtherSeries")
                        : agentName(s.agentId ?? null)
                    }
                    onSelectSeries={(s) => {
                      if (!s.isOther) {
                        toggleAgentFilter(s.agentId ?? null);
                      }
                    }}
                  />
                </>
              </If>

              {/* Full interactive ranking & per-model pricing table */}
              <View style={{ gap: space[8], paddingTop: space[4] }}>
                <Label variant="small" weight={weight.strong} tone="mutedInk">
                  {uiText("usageRankingTitle")}
                </Label>
                <UsageRanking
                  dashboard={dashboard()}
                  filter={filter()}
                  metric={metric()}
                  width={room()}
                  agentName={agentName}
                  onAgent={toggleAgentFilter}
                  onProvider={toggleProviderFilter}
                  onModel={toggleModelFilter}
                  priceLabel={(m) =>
                    findCustomPrice(m.provider, m.model)
                      ? uiText("usageEditPrice")
                      : uiText("usageSetPrice")
                  }
                  onPrice={(m) => {
                    priceDraft.set({
                      provider: m.provider,
                      model: m.model,
                      existing: findCustomPrice(m.provider, m.model),
                    });
                  }}
                />
              </View>
            </>
          </If>

          {/* Unpriced models warning + quick custom price entry */}
          <If when={unpricedBannerRows().length > 0}>
            <View style={{ gap: space[8] }}>
              <Callout
                tone="warning"
                icon="warningFill"
                inline
                title={uiText("usageUnpricedBannerTitle", {
                  count: String(unpricedBannerRows().length),
                })}
                description={uiText("usageUnpricedBannerBody")}
                style={{ paddingHorizontal: 0, paddingVertical: 0 }}
              />
              <View style={{ gap: space[4] }}>
                <Each of={[...unpricedBannerRows()]} key={(m) => m.key}>
                  {(item) => (
                    <View
                      style={{
                        ...row,
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: space[8],
                      }}
                    >
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Label variant="small" mono lines={1}>
                          {item().model}
                        </Label>
                        <Label variant="caption" tone="muted" lines={1}>
                          {`${item().provider} · ${tokens(item().tokens)} · ${uiText("usageUnpricedCount", { count: String(item().unpriced) })}`}
                        </Label>
                      </View>
                      <Button
                        label={uiText("usageSetPrice")}
                        tone="plain"
                        size={control.sm}
                        onPress={() => {
                          priceDraft.set({
                            provider: item().provider,
                            model: item().model,
                            existing: findCustomPrice(
                              item().provider,
                              item().model,
                            ),
                          });
                        }}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </View>
          </If>

          {/* Pricing catalog header + actions */}
          <View
            style={{
              ...row,
              paddingTop: space[16],
              borderTopWidth: border.hair,
              borderColor: c().border,
              justifyContent: "space-between",
              alignItems: "center",
              gap: space[8],
              flexWrap: "wrap",
            }}
          >
            <View style={{ gap: space[2], flex: 1, minWidth: space[64] * 2 }}>
              <Label variant="subtitle" weight={weight.strong}>
                {uiText("usagePricingTitle")}
              </Label>
              <Label variant="caption" tone="muted">
                {uiText("usageSharedPricing")}
              </Label>
              <If when={catalogCaption() !== ""}>
                <Label variant="caption" tone="muted">
                  {catalogCaption()}
                </Label>
              </If>
            </View>
            <View
              style={{
                ...row,
                maxWidth: "100%",
                gap: space[8],
                flexWrap: "wrap",
              }}
            >
              <Button
                label={uiText("usageAddCustomPrice")}
                tone="ghost"
                size={control.md}
                onPress={() => {
                  priceDraft.set({ provider: "", model: "" });
                }}
              />
              <Button
                label={
                  refreshing()
                    ? uiText("usageRefreshingPricing")
                    : uiText("usageRefreshPricing")
                }
                tone="plain"
                size={control.md}
                busy={refreshing()}
                onPress={() => void onRefreshPricing()}
              />
            </View>
          </View>

          {/* Host-persisted custom model prices */}
          <If when={customPrices().length > 0}>
            <View style={{ gap: space[8] }}>
              <Label variant="small" weight={weight.strong} tone="mutedInk">
                {uiText("usageCustomPrices")}
              </Label>
              <View>
                <Each
                  of={customPrices()}
                  key={(cp) => `${cp.provider}/${cp.model}`}
                >
                  {(cp) => (
                    <View
                      style={{
                        ...row,
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: space[8],
                        paddingHorizontal: space[8],
                        paddingVertical: space[8],
                        borderBottomWidth: border.hair,
                        borderColor: c().border,
                      }}
                    >
                      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                        <Label variant="small" mono lines={1}>
                          {cp().model}
                        </Label>
                        <Label variant="caption" tone="muted" lines={1}>
                          {`${cp().provider || uiText("usageAnyProvider")} · in $${cp().input} · out $${cp().output}${cp().cacheRead > 0 ? ` · read $${cp().cacheRead}` : ""}${cp().cacheWrite > 0 ? ` · write $${cp().cacheWrite}` : ""}`}
                        </Label>
                      </View>
                      <Button
                        label={uiText("usageEditPrice")}
                        tone="ghost"
                        size={control.sm}
                        onPress={() => {
                          priceDraft.set({
                            provider: cp().provider,
                            model: cp().model,
                            existing: cp(),
                          });
                        }}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </View>
          </If>

          <If when={host.can("subscription.setMagpie")}>
            <MagpieSetting machineId={props.machineId} />
          </If>
        </View>
      </SmoothScroll>
      <UsagePriceDialog
        draft={priceDraft()}
        phone={phone()}
        onClose={() => {
          priceDraft.set(null);
        }}
        onSaved={() => {
          statusNote.set(uiText("usagePriceSaved"));
        }}
        onRemoved={() => {
          statusNote.set(uiText("usagePriceRemoved"));
        }}
      />
    </>
  );
}
