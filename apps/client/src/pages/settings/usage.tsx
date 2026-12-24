/**
 * Settings › Usage: local-timezone linked token & cost analytics dashboard.
 *
 * Driven by the pure zero-UI view model (`src/usage/model.ts`) over host UTC hourly buckets
 * (`usage.hourly`), with graceful fallback for older hosts:
 * - Linked range switcher (`Today` / `7d` / `14d` / `30d`), metric switch (`Tokens` / `Cost`),
 *   and "Include cache reads" toggle updating KPIs, daily chart, and all breakdowns together.
 * - Stacked daily trend chart with clickable day drilldown.
 * - Same-basis period-over-period deltas (excluding in-progress today).
 * - Non-lying cache hit rate (excluding `cache_reported = 0`) and net cache savings estimate.
 * - Click-to-filter across agent, model, and provider dimensions.
 * - Unpriced model banner + host-persisted custom model pricing editor.
 */
import type {
  AgentUsage,
  CustomModelPrice,
  DayUsage,
  ModelUsage,
  ProviderUsage,
  UsagePricingStatus,
} from "@yuki/client-contracts";
import { computed, effect, type JSX, signal, View } from "nsh";
import {
  Button,
  colors,
  grow,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { holdHostWhile } from "./host-switch";
import { useMachineUsage } from "./machine-usage";
import { UsageRanking } from "./usage-ranking";
import { ToggleSwitch } from "../../ui/selection-controls";
import { control, space, weight } from "../../components/tokens";

import { formatLocale, uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import {
  Callout,
  type ActiveFilter,
  FilterBar,
  Empty,
  Segmented,
} from "../../ui";
import {
  buildUsageDashboard,
  exactTokens,
  formatCost,
  formatDelta,
  formatHitRateValue,
  formatUsd,
  modelFilterKey,
  tokens,
  type UsageFilter,
  type UsageMetricKey,
  type UsageRangeKey,
} from "../../usage";
import { KpiCard } from "../../ui";
import { MagpieSetting } from "../../app/subscription-bar";
import { UsageDailyChart } from "./usage-chart";
import { type CustomPriceDraft, UsagePriceDialog } from "./usage-price-dialog";

const dashboardWidth = 1000;

export function UsageSettings(
  props: { phone?: boolean; machineId?: string; picker?: JSX.Element } = {},
) {
  const host = useHost();
  const c = colors();
  const room = signal(0);
  const narrow = () => room() < 680;
  const phone = () => props.phone === true;

  const range = signal<UsageRangeKey>("7d");
  const metric = signal<UsageMetricKey>("tokens");
  const includeCacheReads = signal(true);
  const selectedDay = signal<string | null>(null);
  const filter = signal<UsageFilter>({});
  const refreshing = signal(false);
  const statusNote = signal<string | undefined>(undefined);
  const priceDraft = signal<CustomPriceDraft | null>(null);

  holdHostWhile(() => !!priceDraft());
  follow(() => "usage");
  let previous = props.machineId;
  effect(() => {
    if (previous === props.machineId) return;
    previous = props.machineId;
    selectedDay.set(null);
    filter.set({});
  });

  const hourly = useMachineUsage(() => props.machineId);
  const since = () => host.section<number | null>("usage", "since");
  const customPrices = () =>
    host.section<CustomModelPrice[]>("usage", "customPrices") ?? [];
  const legacyAgents = () =>
    host.section<AgentUsage[]>("usage", "agents") ?? [];
  const legacyDays = () => host.section<DayUsage[]>("usage", "days") ?? [];
  const legacyProviders = () =>
    host.section<ProviderUsage[]>("usage", "providers") ?? [];
  const legacyModels = () =>
    host.section<ModelUsage[]>("usage", "models") ?? [];
  const pricing = () => host.section<UsagePricingStatus>("usage", "pricing");

  const dashboard = computed(() =>
    buildUsageDashboard({
      hourly: hourly(),
      legacy: props.machineId
        ? undefined
        : {
            days: legacyDays(),
            agents: legacyAgents(),
            models: legacyModels(),
            providers: legacyProviders(),
          },
      range: range(),
      metric: metric(),
      includeCacheReads: includeCacheReads(),
      selectedDay: selectedDay(),
      filter: filter(),
      since: props.machineId ? undefined : since(),
      now: Date.now(),
    }),
  );

  const emptyMessage = () => {
    const state = host.state();
    if (state.status !== "open") return uiText("problemOffline");
    if (state.missing.usage) return uiText("usageUnavailable");
    if (!state.targets.usage) return uiText("usageLoading");
    if (props.machineId && !hourly()) return uiText("usageNoMachineData");
    return uiText(props.machineId ? "usageNoMachineRecords" : "usageEmptyAll");
  };

  const agentName = (agentId: string | null): string => {
    if (agentId === null) return uiText("usageNoAgent");
    return host.agentDisplay(agentId)?.name ?? uiText("taskDeletedAgent");
  };

  const findCustomPrice = (
    provider: string,
    model: string,
  ): CustomModelPrice | undefined => {
    const p = provider.trim().toLowerCase();
    const m = model.trim().toLowerCase();
    return (
      customPrices().find(
        (c) => c.provider.toLowerCase() === p && c.model.toLowerCase() === m,
      ) ??
      customPrices().find(
        (c) => c.provider === "" && c.model.toLowerCase() === m,
      )
    );
  };

  const onRefreshPricing = async () => {
    if (refreshing()) return;
    refreshing.set(true);
    statusNote.set(undefined);
    try {
      const res = (await host.call("usage", "refreshPricing", {})) as
        | { ok?: boolean; models?: number }
        | undefined;
      if (res?.ok) {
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

  const toggleAgentFilter = (agentId: string | null) => {
    filter.update((prev) => ({
      ...prev,
      agentId: prev.agentId === agentId ? undefined : agentId,
    }));
  };

  const toggleModelFilter = (provider: string, model: string) => {
    const key = modelFilterKey(provider, model);
    filter.update((prev) => ({
      ...prev,
      modelKey: prev.modelKey === key ? undefined : key,
    }));
  };

  const toggleProviderFilter = (provider: string) => {
    filter.update((prev) => ({
      ...prev,
      provider: prev.provider === provider ? undefined : provider,
    }));
  };

  const activeFilters = () => {
    const items: ActiveFilter[] = [];
    const { agentId, modelKey, provider } = filter();
    const day = selectedDay();
    if (day)
      items.push({
        id: "day",
        label: uiText("usageDaySelected", { day }),
        remove: () => selectedDay.set(null),
      });
    if (agentId !== undefined)
      items.push({
        id: "agent",
        label: uiText("usageFilterAgent", { name: agentName(agentId) }),
        remove: () =>
          filter.update((prev) => ({ ...prev, agentId: undefined })),
      });
    if (modelKey !== undefined)
      items.push({
        id: "model",
        label: uiText("usageFilterModel", { name: activeModelLabel() }),
        remove: () =>
          filter.update((prev) => ({ ...prev, modelKey: undefined })),
      });
    if (provider !== undefined)
      items.push({
        id: "provider",
        label: uiText("usageFilterProvider", { name: provider }),
        remove: () =>
          filter.update((prev) => ({ ...prev, provider: undefined })),
      });
    return items;
  };

  const clearAllFilters = () => {
    selectedDay.set(null);
    filter.set({});
  };

  const catalogCaption = (): string => {
    if (statusNote() !== undefined) return statusNote()!;
    const p = pricing();
    if (!p) return "";
    const custom = p.customCount ?? customPrices().length;
    if (custom > 0) {
      return uiText("usagePricingCatalogWithCustom", {
        count: String(p.models),
        custom: String(custom),
      });
    }
    return uiText("usagePricingCatalog", { count: String(p.models) });
  };

  const deltaLabel = (change: number | null): string | undefined => {
    if (change === null) return undefined;
    const cmp = dashboard().comparison;
    const suffix =
      cmp.baseDay !== null
        ? uiText("usageDayDelta", { day: cmp.baseDay.slice(5) })
        : uiText("usagePeriodDelta", { days: String(cmp.comparedDays) });
    return `${formatDelta(change)} ${suffix}`;
  };

  const activeModelLabel = (): string => {
    const key = filter().modelKey;
    if (key === undefined) return "";
    const idx = key.indexOf("\u0000");
    return idx >= 0 ? key.slice(idx + 1) : key;
  };

  const locale = () => formatLocale();

  const rangeOptions = () =>
    [
      { value: "today" as const, label: uiText("usageToday") },
      { value: "7d" as const, label: uiText("usage7d") },
      { value: "14d" as const, label: uiText("usage14d") },
      { value: "30d" as const, label: uiText("usage30d") },
    ] as const;

  const metricOptions = () =>
    [
      { value: "tokens" as const, label: uiText("usageTokensMetric") },
      { value: "cost" as const, label: uiText("usageCostMetric") },
    ] as const;

  const unpricedBannerRows = () =>
    dashboard().unpricedModels.length > 0
      ? dashboard().unpricedModels
      : dashboard().allUnpricedModels;

  return (
    <>
      <SmoothScroll style={grow}>
        <View
          onLayout={({ bounds }) => room.set(bounds.size.width)}
          style={{
            width: "100%",
            maxWidth: dashboardWidth,
            alignSelf: "center",
            padding: space[16],
            gap: space[20],
          }}
        >
          <View style={{ ...row, gap: space[12], flexWrap: "wrap" }}>
            <Label variant="title" weight={weight.strong}>
              {uiText("usageOverview")}
            </Label>
            <Label variant="small" tone="mutedInk">
              {[dashboard().rangeDays[0], dashboard().rangeDays.at(-1)]
                .filter((d, i, a) => d && a.indexOf(d) === i)
                .join(" – ")}
            </Label>
            {props.picker}
          </View>
          <View
            style={{
              ...row,
              justifyContent: "space-between",
              alignItems: "center",
              gap: space[8],
              rowGap: space[8],
              flexWrap: "wrap",
            }}
          >
            <View
              style={{
                ...row,
                maxWidth: "100%",
                gap: space[8],
                flexWrap: "wrap",
              }}
            >
              <Segmented
                options={rangeOptions()}
                value={range()}
                height={control.lg}
                boldActive
                onChange={(next) => {
                  range.set(next);
                  selectedDay.set(null);
                }}
              />
              <Segmented
                options={metricOptions()}
                value={metric()}
                height={control.lg}
                boldActive
                onChange={metric.set}
              />
            </View>
            <View style={{ ...row, gap: space[8] }}>
              <Label variant="small" tone="mutedInk">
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
              <View
                style={{
                  flexDirection: narrow() ? "column" : "row",
                  gap: space[16],
                  paddingVertical: space[12],
                  borderTopWidth: 1,
                  borderBottomWidth: 1,
                  borderColor: c().border,
                }}
              >
                <View
                  style={{
                    ...row,
                    gap: space[16],
                    flex: narrow() ? undefined : 1,
                    alignItems: "stretch",
                  }}
                >
                  <KpiCard
                    label={uiText("usageTokensMetric")}
                    value={
                      dashboard().summary.noData
                        ? "—"
                        : tokens(dashboard().summary.displayTokens)
                    }
                    sub={
                      dashboard().summary.noData
                        ? uiText("usageEmpty")
                        : [
                            uiText("usageRequests", {
                              count: dashboard().summary.requests,
                            }),
                            uiText("usageFailedCount", {
                              count: dashboard().summary.failed,
                            }),
                          ].join(" · ")
                    }
                    delta={deltaLabel(dashboard().comparison.tokenChange)}
                    hint={
                      dashboard().summary.requests > 0
                        ? [
                            uiText("usageExact", {
                              count: exactTokens(
                                dashboard().summary.displayTokens,
                                locale(),
                              ),
                            }),
                            uiText("usageBreakdown", {
                              input: exactTokens(
                                dashboard().summary.input,
                                locale(),
                              ),
                              output: exactTokens(
                                dashboard().summary.output,
                                locale(),
                              ),
                              cache: exactTokens(
                                dashboard().summary.cacheRead +
                                  dashboard().summary.cacheWrite,
                                locale(),
                              ),
                            }),
                          ]
                        : undefined
                    }
                  />
                  <KpiCard
                    label={uiText("usageCost")}
                    value={
                      dashboard().summary.noData
                        ? "—"
                        : formatCost(
                            dashboard().summary.cost,
                            dashboard().summary.unpriced,
                            locale(),
                          )
                    }
                    sub={
                      dashboard().summary.unpriced > 0
                        ? uiText("usageUnpricedCount", {
                            count: String(dashboard().summary.unpriced),
                          })
                        : dashboard().summary.providerCost > 0
                          ? `${uiText("usageProviderCostLabel")} ${formatUsd(dashboard().summary.providerCost, { locale: locale() })}`
                          : dashboard().summary.cost === null
                            ? uiText("usageNoDataShort")
                            : uiText("usageCatalogCostLabel")
                    }
                    delta={deltaLabel(dashboard().comparison.costChange)}
                    hint={
                      dashboard().summary.unpriced > 0
                        ? [
                            uiText("usagePartialCostNote", {
                              count: String(dashboard().summary.unpriced),
                              tokens: tokens(
                                dashboard().summary.unpricedTokens,
                              ),
                            }),
                          ]
                        : undefined
                    }
                  />
                </View>
                <View
                  style={{
                    ...row,
                    gap: space[16],
                    flex: narrow() ? undefined : 1,
                    alignItems: "stretch",
                  }}
                >
                  <KpiCard
                    label={uiText("usageCacheHitRate")}
                    value={formatHitRateValue(dashboard().summary.hitRate)}
                    sub={
                      dashboard().summary.cacheReportedPrompt > 0
                        ? `${tokens(dashboard().summary.cacheReportedRead)} / ${tokens(dashboard().summary.cacheReportedPrompt)}`
                        : uiText("usageNoDataShort")
                    }
                  />
                  <KpiCard
                    label={uiText("usageCacheSavings")}
                    value={formatUsd(dashboard().summary.cacheSavings, {
                      locale: locale(),
                    })}
                    sub={
                      dashboard().summary.cacheRead > 0
                        ? `${uiText("usageCacheRead")} ${tokens(dashboard().summary.cacheRead)}`
                        : uiText("usageNoDataShort")
                    }
                    hint={[uiText("usageCacheSavingsHint")]}
                  />
                </View>
              </View>

              <If
                when={dashboard().activeDay && dashboard().summary.requests > 0}
              >
                <Label variant="caption" tone="mutedInk">
                  {uiText("usageExactSplit", {
                    input: exactTokens(dashboard().summary.input, locale()),
                    output: exactTokens(dashboard().summary.output, locale()),
                    read: exactTokens(dashboard().summary.cacheRead, locale()),
                    write: exactTokens(
                      dashboard().summary.cacheWrite,
                      locale(),
                    ),
                  })}
                </Label>
              </If>
              {/* Daily stacked trend chart */}
              <View style={{ gap: space[8] }}>
                <View
                  style={{
                    ...row,
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: space[8],
                  }}
                >
                  <Label variant="small" weight={weight.strong} tone="mutedInk">
                    {[
                      uiText("usageDaily"),
                      metric() === "tokens"
                        ? uiText("usageTokensMetric")
                        : uiText("usageCostMetric"),
                    ].join(" · ")}
                  </Label>
                  <Label variant="caption" tone="muted">
                    {uiText("usageDailyHint")}
                  </Label>
                </View>
                <UsageDailyChart
                  series={dashboard().dailySeries}
                  metric={metric()}
                  includeCacheReads={includeCacheReads()}
                  selectedDay={dashboard().activeDay}
                  phone={narrow()}
                  onSelectDay={selectedDay.set}
                />
              </View>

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
                onPrice={(m) =>
                  priceDraft.set({
                    provider: m.provider,
                    model: m.model,
                    existing: findCustomPrice(m.provider, m.model),
                  })
                }
              />
            </>
          </If>

          {/* Unpriced models warning + quick custom price entry */}
          <If when={unpricedBannerRows().length > 0}>
            <View
              style={{
                gap: space[8],
              }}
            >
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
                        onPress={() =>
                          priceDraft.set({
                            provider: item().provider,
                            model: item().model,
                            existing: findCustomPrice(
                              item().provider,
                              item().model,
                            ),
                          })
                        }
                      />
                    </View>
                  )}
                </Each>
              </View>
            </View>
          </If>

          {/* Header + catalog actions */}
          <View
            style={{
              ...row,
              paddingTop: space[16],
              borderTopWidth: 1,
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
                onPress={() => priceDraft.set({ provider: "", model: "" })}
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
                        borderBottomWidth: 1,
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
                        onPress={() =>
                          priceDraft.set({
                            provider: cp().provider,
                            model: cp().model,
                            existing: cp(),
                          })
                        }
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
        onClose={() => priceDraft.set(null)}
        onSaved={() => statusNote.set(uiText("usagePriceSaved"))}
        onRemoved={() => statusNote.set(uiText("usagePriceRemoved"))}
      />
    </>
  );
}
