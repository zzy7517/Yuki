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
  UsageHourBucket,
  UsagePricingStatus,
} from "@eta/client-contracts";
import { effect, signal, View } from "nsh";
import {
  Button,
  Caption,
  colors,
  grow,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { hoverFade } from "../../components/motion";
import { ToggleSwitch } from "../../components/toggle-switch";
import { control, space, weight } from "../../components/tokens";
import { corner, Skin } from "../../components/window-style";
import { formatLocale, uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { Callout, Chip, Empty, Segmented } from "../../ui";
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
import { HintBox } from "../../usage/hint-box";
import { UsageDailyChart } from "./usage-chart";
import { type CustomPriceDraft, UsagePriceDialog } from "./usage-price-dialog";

/** Minimum proportional fill percent so small non-zero rows remain visible. */
const minBarPercent = 2;

export function UsageSettings(props: { phone?: boolean } = {}) {
  const host = useHost();
  const c = colors();
  const skin = Skin();
  const phone = () => props.phone === true;

  const range = signal<UsageRangeKey>("7d");
  const metric = signal<UsageMetricKey>("tokens");
  const includeCacheReads = signal(true);
  const selectedDay = signal<string | null>(null);
  const filter = signal<UsageFilter>({});
  const refreshing = signal(false);
  const statusNote = signal<string | undefined>(undefined);
  const priceDraft = signal<CustomPriceDraft | null>(null);

  effect(() => follow(() => "usage"));

  const hourly = () => host.section<UsageHourBucket[]>("usage", "hourly");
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

  const dashboard = () =>
    buildUsageDashboard({
      hourly: hourly(),
      legacy: {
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
      since: since(),
      now: Date.now(),
    });

  const agentName = (agentId: string | null): string => {
    if (agentId === null) return uiText("usageNoAgent");
    return host.agents().find((a) => a.id === agentId)?.name ?? agentId;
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

  const hasActiveFilters = () =>
    selectedDay() !== null ||
    filter().agentId !== undefined ||
    filter().modelKey !== undefined ||
    filter().provider !== undefined;

  const filterCount = () =>
    (selectedDay() !== null ? 1 : 0) +
    (filter().agentId !== undefined ? 1 : 0) +
    (filter().modelKey !== undefined ? 1 : 0) +
    (filter().provider !== undefined ? 1 : 0);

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

  const maxAgentValue = () =>
    Math.max(
      1e-9,
      ...dashboard().agents.map((a) =>
        metric() === "cost" ? (a.cost ?? 0) : a.displayTokens,
      ),
    );

  const maxProviderValue = () =>
    Math.max(
      1e-9,
      ...dashboard().providers.map((p) =>
        metric() === "cost" ? (p.cost ?? 0) : p.displayTokens,
      ),
    );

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
    <SmoothScroll style={grow}>
      <View style={{ padding: space[16], gap: space[16] }}>
        {/* Header + catalog actions */}
        <View
          style={{
            ...row,
            justifyContent: "space-between",
            alignItems: "center",
            gap: space[8],
            flexWrap: "wrap",
          }}
        >
          <View style={{ gap: space[2], flex: 1, minWidth: 0 }}>
            <Label variant="subtitle" weight={weight.strong}>
              {uiText("usageTitle")}
            </Label>
            <If when={catalogCaption() !== ""}>
              <Label variant="caption" tone="muted">
                {catalogCaption()}
              </Label>
            </If>
          </View>
          <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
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

        {/* Unified filter/view control bar: range + metric + cache-reads toggle */}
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
          <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
            <Segmented
              options={rangeOptions()}
              value={range()}
              height={control.md}
              onChange={(next) => {
                range.set(next);
                selectedDay.set(null);
              }}
            />
            <Segmented
              options={metricOptions()}
              value={metric()}
              height={control.md}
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

        {/* Active drilldown & cross-filter chips */}
        <If when={hasActiveFilters()}>
          <View
            style={{
              ...row,
              gap: space[8],
              flexWrap: "wrap",
              alignItems: "center",
            }}
          >
            <If when={selectedDay()}>
              {(day) => (
                <Chip
                  label={uiText("usageDaySelected", { day: day() })}
                  selected
                  onRemove={() => selectedDay.set(null)}
                />
              )}
            </If>
            <If when={filter().agentId !== undefined}>
              <Chip
                label={uiText("usageFilterAgent", {
                  name: agentName(filter().agentId ?? null),
                })}
                selected
                onRemove={() =>
                  filter.update((prev) => ({ ...prev, agentId: undefined }))
                }
              />
            </If>
            <If when={filter().modelKey !== undefined}>
              <Chip
                label={uiText("usageFilterModel", {
                  name: activeModelLabel(),
                })}
                selected
                onRemove={() =>
                  filter.update((prev) => ({ ...prev, modelKey: undefined }))
                }
              />
            </If>
            <If when={filter().provider !== undefined}>
              <Chip
                label={uiText("usageFilterProvider", {
                  name: filter().provider ?? "",
                })}
                selected
                onRemove={() =>
                  filter.update((prev) => ({ ...prev, provider: undefined }))
                }
              />
            </If>
            <If when={filterCount() > 1}>
              <Button
                label={uiText("usageClearFilters")}
                tone="ghost"
                size={control.sm}
                onPress={clearAllFilters}
              />
            </If>
          </View>
        </If>

        {/* Empty state when the host has recorded nothing yet */}
        <If
          when={dashboard().hasAnyData}
          else={
            <View style={{ paddingVertical: space[32] }}>
              <Empty title={uiText("usageEmptyAll")} width="narrow" />
            </View>
          }
        >
          <>
            {/* KPI 2x2 grid: Tokens, Cost, Cache Hit Rate, Cache Saved */}
            <View style={{ gap: space[8] }}>
              <View style={{ ...row, gap: space[8], alignItems: "stretch" }}>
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
                      : uiText("usageRequests", {
                          count: String(dashboard().summary.requests),
                        })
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
                        : uiText("usageRequests", {
                            count: String(dashboard().summary.requests),
                          })
                  }
                  delta={deltaLabel(dashboard().comparison.costChange)}
                  hint={
                    dashboard().summary.unpriced > 0
                      ? [
                          uiText("usagePartialCostNote", {
                            count: String(dashboard().summary.unpriced),
                            tokens: tokens(dashboard().summary.unpricedTokens),
                          }),
                        ]
                      : undefined
                  }
                />
              </View>
              <View style={{ ...row, gap: space[8], alignItems: "stretch" }}>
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

            {/* Unpriced models warning + quick custom price entry */}
            <If when={unpricedBannerRows().length > 0}>
              <View
                style={{
                  gap: space[8],
                  padding: space[12],
                  borderWidth: 1,
                  borderColor: c().warningLine,
                  borderRadius: corner(skin(), "lg"),
                  backgroundColor: c().warningFill,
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

            {/* Daily stacked trend chart */}
            <View style={{ gap: space[8] }}>
              <View
                style={{
                  ...row,
                  justifyContent: "space-between",
                  alignItems: "baseline",
                  gap: space[8],
                }}
              >
                <Label variant="small" weight={weight.strong} tone="mutedInk">
                  {uiText("usageDaily")}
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
                phone={phone()}
                onSelectDay={selectedDay.set}
              />
            </View>

            {/* Linked By agent */}
            <If when={dashboard().agents.length > 0}>
              <View style={{ gap: space[8] }}>
                <Label variant="small" weight={weight.strong} tone="mutedInk">
                  {uiText("usageByAgent")}
                </Label>
                <View style={{ gap: space[4] }}>
                  <Each
                    of={[...dashboard().agents]}
                    key={(a) => a.agentId ?? "__none__"}
                  >
                    {(a) => {
                      const active = () => filter().agentId === a().agentId;
                      const val = () =>
                        metric() === "cost"
                          ? (a().cost ?? 0)
                          : a().displayTokens;
                      const pct = () =>
                        val() > 0
                          ? Math.max(
                              minBarPercent,
                              Math.round((val() / maxAgentValue()) * 100),
                            )
                          : 0;
                      const detail = () => {
                        const parts = [
                          tokens(a().displayTokens),
                          formatCost(a().cost, a().unpriced, locale()),
                        ];
                        if (a().hitRate !== null) {
                          parts.push(
                            uiText("usageCacheHitShort", {
                              rate: formatHitRateValue(a().hitRate),
                            }),
                          );
                        }
                        return parts.join(" · ");
                      };
                      return (
                        <View
                          role="button"
                          accessibilityLabel={agentName(a().agentId)}
                          accessibilityState={{ selected: active() }}
                          onPress={() => toggleAgentFilter(a().agentId)}
                          hoverStyle={{ backgroundColor: c().selectedSoft }}
                          style={{
                            gap: space[4],
                            paddingHorizontal: space[8],
                            paddingVertical: space[8],
                            backgroundColor: active()
                              ? c().selected
                              : "transparent",
                            borderBottomWidth: 1,
                            borderColor: c().border,
                            cursor: "pointer",
                            ...hoverFade(),
                          }}
                        >
                          <View
                            style={{
                              ...row,
                              justifyContent: "space-between",
                              gap: space[8],
                            }}
                          >
                            <Label
                              variant="small"
                              weight={active() ? weight.strong : weight.medium}
                              lines={1}
                              style={{ flex: 1, minWidth: 0 }}
                            >
                              {agentName(a().agentId)}
                            </Label>
                            <Label variant="caption" tone="muted" mono>
                              {detail()}
                            </Label>
                          </View>
                          <View
                            style={{
                              height: space[4],
                              borderRadius: corner(skin(), "sm"),
                              backgroundColor: c().surface,
                              overflow: "hidden",
                            }}
                          >
                            <View
                              style={{
                                height: space[4],
                                width: `${pct()}%`,
                                backgroundColor: c().chartInput,
                              }}
                            />
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </View>
            </If>

            {/* Linked By model */}
            <If when={dashboard().models.length > 0}>
              <View style={{ gap: space[8] }}>
                <Label variant="small" weight={weight.strong} tone="mutedInk">
                  {uiText("usageByModel")}
                </Label>
                <View>
                  <Each of={[...dashboard().models]} key={(m) => m.key}>
                    {(m) => {
                      const active = () => filter().modelKey === m().key;
                      const custom = () =>
                        findCustomPrice(m().provider, m().model);
                      const subLine = () => {
                        const parts = [
                          m().provider,
                          uiText("usageRequests", {
                            count: String(m().requests),
                          }),
                        ];
                        if (m().hitRate !== null) {
                          parts.push(
                            uiText("usageCacheHitShort", {
                              rate: formatHitRateValue(m().hitRate),
                            }),
                          );
                        }
                        if (m().unpriced > 0) {
                          parts.push(
                            uiText("usageUnpricedCount", {
                              count: String(m().unpriced),
                            }),
                          );
                        }
                        return parts.join(" · ");
                      };
                      return (
                        <View
                          style={{
                            ...row,
                            justifyContent: "space-between",
                            alignItems: "center",
                            gap: space[8],
                            paddingHorizontal: space[8],
                            paddingVertical: space[8],
                            backgroundColor: active()
                              ? c().selected
                              : "transparent",
                            borderBottomWidth: 1,
                            borderColor: c().border,
                          }}
                        >
                          <View
                            role="button"
                            accessibilityLabel={m().model}
                            accessibilityState={{ selected: active() }}
                            onPress={() =>
                              toggleModelFilter(m().provider, m().model)
                            }
                            style={{
                              flex: 1,
                              minWidth: 0,
                              gap: space[2],
                              cursor: "pointer",
                            }}
                          >
                            <Label
                              variant="small"
                              weight={active() ? weight.strong : weight.medium}
                              mono
                              lines={1}
                            >
                              {m().model}
                            </Label>
                            <Label variant="caption" tone="muted" lines={1}>
                              {subLine()}
                            </Label>
                          </View>
                          <View
                            style={{
                              ...row,
                              gap: space[8],
                              alignItems: "center",
                              flexShrink: 0,
                            }}
                          >
                            <Label variant="caption" tone="mutedInk" mono>
                              {`${tokens(m().displayTokens)} · ${formatCost(m().cost, m().unpriced, locale())}`}
                            </Label>
                            <Button
                              label={
                                custom() !== undefined
                                  ? uiText("usageEditPrice")
                                  : uiText("usageSetPrice")
                              }
                              tone="ghost"
                              size={control.sm}
                              onPress={() =>
                                priceDraft.set({
                                  provider: m().provider,
                                  model: m().model,
                                  existing: custom(),
                                })
                              }
                            />
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </View>
            </If>

            {/* Linked By provider */}
            <If when={dashboard().providers.length > 0}>
              <View style={{ gap: space[8] }}>
                <Label variant="small" weight={weight.strong} tone="mutedInk">
                  {uiText("usageByProvider")}
                </Label>
                <View style={{ gap: space[4] }}>
                  <Each of={[...dashboard().providers]} key={(p) => p.provider}>
                    {(p) => {
                      const active = () => filter().provider === p().provider;
                      const val = () =>
                        metric() === "cost"
                          ? (p().cost ?? 0)
                          : p().displayTokens;
                      const pct = () =>
                        val() > 0
                          ? Math.max(
                              minBarPercent,
                              Math.round((val() / maxProviderValue()) * 100),
                            )
                          : 0;
                      return (
                        <View
                          role="button"
                          accessibilityLabel={p().provider}
                          accessibilityState={{ selected: active() }}
                          onPress={() => toggleProviderFilter(p().provider)}
                          hoverStyle={{ backgroundColor: c().selectedSoft }}
                          style={{
                            gap: space[4],
                            paddingHorizontal: space[8],
                            paddingVertical: space[8],
                            backgroundColor: active()
                              ? c().selected
                              : "transparent",
                            borderBottomWidth: 1,
                            borderColor: c().border,
                            cursor: "pointer",
                            ...hoverFade(),
                          }}
                        >
                          <View
                            style={{
                              ...row,
                              justifyContent: "space-between",
                              gap: space[8],
                            }}
                          >
                            <View
                              style={{
                                ...row,
                                gap: space[8],
                                flex: 1,
                                minWidth: 0,
                              }}
                            >
                              <Label
                                variant="small"
                                weight={
                                  active() ? weight.strong : weight.medium
                                }
                                lines={1}
                              >
                                {p().provider}
                              </Label>
                              <If when={p().failed > 0}>
                                <Label variant="caption" tone="warningInk">
                                  {uiText("usageFailedCount", {
                                    count: String(p().failed),
                                  })}
                                </Label>
                              </If>
                            </View>
                            <Label variant="caption" tone="muted" mono>
                              {`${tokens(p().displayTokens)} · ${formatCost(p().cost, p().unpriced, locale())}`}
                            </Label>
                          </View>
                          <View
                            style={{
                              height: space[4],
                              borderRadius: corner(skin(), "sm"),
                              backgroundColor: c().surface,
                              overflow: "hidden",
                            }}
                          >
                            <View
                              style={{
                                height: space[4],
                                width: `${pct()}%`,
                                backgroundColor: c().chartCacheWrite,
                              }}
                            />
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </View>
            </If>
          </>
        </If>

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
      </View>

      <UsagePriceDialog
        draft={priceDraft()}
        phone={phone()}
        onClose={() => priceDraft.set(null)}
        onSaved={() => statusNote.set(uiText("usagePriceSaved"))}
        onRemoved={() => statusNote.set(uiText("usagePriceRemoved"))}
      />
    </SmoothScroll>
  );
}

function KpiCard(props: {
  label: string;
  value: string;
  sub: string;
  delta?: string;
  hint?: string[];
}) {
  const c = colors();
  const skin = Skin();
  return (
    <View
      tooltip={props.hint ? <HintBox lines={props.hint} /> : undefined}
      style={{
        flex: 1,
        minWidth: 0,
        padding: space[12],
        borderRadius: corner(skin(), "lg"),
        borderWidth: 1,
        borderColor: c().border,
        backgroundColor: c().surface,
        gap: space[4],
      }}
    >
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          alignItems: "center",
          gap: space[4],
        }}
      >
        <Caption tone="muted" text={props.label} />
        <If when={props.delta}>
          {(d) => (
            <Label variant="caption" tone="mutedInk" mono lines={1}>
              {d()}
            </Label>
          )}
        </If>
      </View>
      <Label variant="subtitle" weight={weight.strong} mono lines={1}>
        {props.value}
      </Label>
      <Label variant="caption" tone="muted" lines={1}>
        {props.sub}
      </Label>
    </View>
  );
}
