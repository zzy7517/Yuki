/**
 * Stacked daily trend chart for Settings › Usage, built purely with nsh primitives and theme
 * chart tokens (`theme.ts`: `chartInput`, `chartOutput`, `chartCacheWrite`, `chartCacheRead`).
 *
 * Design rules:
 * - Single Y-scale, recessive grid/baseline, text in text tokens (never series colors).
 * - 2px surface gap between stacked segments; top data-end rounded via `corner(skin(), "sm")` and
 *   anchored flat to the baseline.
 * - Hover tooltip on every day slot; click a day to drill down (click again to clear).
 */
import { View } from "nsh";
import { colors, Label, row } from "../../components";
import { hoverFade } from "../../components/motion";
import { border, opacity, space, weight } from "../../components/tokens";
import { corner, Skin } from "../../components/window-style";
import { formatLocale, uiText } from "../../i18n";
import {
  exactTokens,
  formatCost,
  formatHitRateValue,
  formatUsd,
  shortDayLabel,
  tokens,
  type UsageDayPoint,
  type UsageMetricKey,
} from "../../usage";
import { HintBox } from "../../ui/hint-box";

/** Chart geometry constants, all on the 4px design grid. */
const chartPlotHeight = 144;
const chartMinSegment = 4;
const chartMaxBarWidth = 28;
const legendSwatchSize = 8;
const unpricedPipSize = 4;

interface StackSegment {
  readonly key: string;
  readonly value: number;
  readonly colorKey:
    | "chartInput"
    | "chartOutput"
    | "chartCacheWrite"
    | "chartCacheRead";
}

function segmentsOf(
  point: UsageDayPoint,
  metric: UsageMetricKey,
  includeCacheReads: boolean,
): StackSegment[] {
  if (point.noData || point.requests === 0) {
    return [];
  }
  if (metric === "cost") {
    const out: StackSegment[] = [];
    if (point.catalogCost > 0) {
      out.push({
        key: "catalog",
        value: point.catalogCost,
        colorKey: "chartInput",
      });
    }
    if (point.providerCost > 0) {
      out.push({
        key: "provider",
        value: point.providerCost,
        colorKey: "chartCacheWrite",
      });
    }
    return out;
  }
  const out: StackSegment[] = [];
  if (point.input > 0) {
    out.push({ key: "input", value: point.input, colorKey: "chartInput" });
  }
  if (point.output > 0) {
    out.push({ key: "output", value: point.output, colorKey: "chartOutput" });
  }
  if (point.cacheWrite > 0) {
    out.push({
      key: "cacheWrite",
      value: point.cacheWrite,
      colorKey: "chartCacheWrite",
    });
  }
  if (includeCacheReads && point.cacheRead > 0) {
    out.push({
      key: "cacheRead",
      value: point.cacheRead,
      colorKey: "chartCacheRead",
    });
  }
  return out;
}

function metricValueOf(point: UsageDayPoint, metric: UsageMetricKey): number {
  if (point.noData) {
    return 0;
  }
  return metric === "cost" ? (point.cost ?? 0) : point.displayTokens;
}

/** Decide which day indices receive an X-axis tick label so labels never collide. */
function visibleTickIndices(count: number, phone: boolean): Set<number> {
  const out = new Set<number>();
  if (count <= 0) {
    return out;
  }
  if (count === 1) {
    out.add(0);
    return out;
  }
  if (!phone && count <= 7) {
    for (let i = 0; i < count; i++) {
      out.add(i);
    }
    return out;
  }
  const targetTicks = phone ? 3 : 5;
  out.add(0);
  out.add(count - 1);
  if (count > 2) {
    const step = (count - 1) / (targetTicks - 1);
    for (let k = 1; k < targetTicks - 1; k++) {
      out.add(Math.round(k * step));
    }
  }
  return out;
}

function tooltipLinesOf(
  point: UsageDayPoint,
  includeCacheReads: boolean,
): string[] {
  const locale = formatLocale();
  const title = point.isToday
    ? `${point.day} · ${uiText("usageToday")}`
    : point.day;
  if (point.noData) {
    return [title, uiText("usageNoData")];
  }
  if (point.requests === 0) {
    return [title, uiText("usageTok", { count: "0" })];
  }
  const totalTok = includeCacheReads ? point.allTokens : point.displayTokens;
  const costText = formatCost(point.cost, point.unpriced, locale);
  const lines = [
    title,
    `${uiText("usageExact", { count: exactTokens(totalTok, locale) })} · ${costText}`,
    uiText("usageBreakdown", {
      input: exactTokens(point.input, locale),
      output: exactTokens(point.output, locale),
      cache: exactTokens(point.cacheRead + point.cacheWrite, locale),
    }),
  ];
  if (point.hitRate !== null) {
    lines.push(
      `${uiText("usageCacheHitRate")}: ${formatHitRateValue(point.hitRate)}`,
    );
  }
  if (point.unpriced > 0) {
    lines.push(uiText("usageUnpricedCount", { count: String(point.unpriced) }));
  }
  return lines;
}

export function UsageDailyChart(props: {
  series: readonly UsageDayPoint[];
  metric: UsageMetricKey;
  includeCacheReads: boolean;
  selectedDay: string | null;
  phone: boolean;
  onSelectDay: (day: string | null) => void;
}) {
  const c = colors();
  const skin = Skin();
  const maxVal = (): number => {
    let m = 0;
    for (const p of props.series) {
      const v = metricValueOf(p, props.metric);
      if (v > m) {
        m = v;
      }
    }
    return m;
  };
  const hasProviderCost = (): boolean =>
    props.series.some((p): boolean => p.providerCost > 0);
  const ticks = (): Set<number> =>
    visibleTickIndices(props.series.length, props.phone);
  const legendItems = (): { label: string; color: string }[] => {
    if (props.metric === "cost") {
      if (!hasProviderCost()) {
        return [];
      }
      return [
        { label: uiText("usageCatalogCostLabel"), color: c().chartInput },
        { label: uiText("usageProviderCostLabel"), color: c().chartCacheWrite },
      ];
    }
    return [
      { label: uiText("usageInput"), color: c().chartInput },
      { label: uiText("usageOutput"), color: c().chartOutput },
      { label: uiText("usageCacheWrite"), color: c().chartCacheWrite },
      ...(props.includeCacheReads
        ? [{ label: uiText("usageCacheRead"), color: c().chartCacheRead }]
        : []),
    ];
  };
  const maxLabel = (): string => {
    const m = maxVal();
    if (m <= 0) {
      return "—";
    }
    return props.metric === "cost"
      ? formatUsd(m, { locale: formatLocale() })
      : tokens(m);
  };
  const barGap = (): 2 | 4 => (props.series.length > 14 ? space[2] : space[4]);

  return (
    <View
      style={{
        gap: space[8],
        padding: space[12],
        borderWidth: 1,
        borderColor: c().border,
        borderRadius: corner(skin(), "lg"),
        backgroundColor: c().canvas,
      }}
    >
      {/* Header + scale ceiling + legend */}
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          alignItems: "center",
          gap: space[8],
          flexWrap: "wrap",
        }}
      >
        <View style={{ ...row, gap: space[12], flexWrap: "wrap" }}>
          <Each of={legendItems()} key={(item) => item.label}>
            {(item) => (
              <View style={{ ...row, gap: space[4] }}>
                <View
                  style={{
                    width: legendSwatchSize,
                    height: legendSwatchSize,
                    borderRadius: corner(skin(), "sm"),
                    backgroundColor: item().color,
                  }}
                />
                <Label variant="caption" tone="mutedInk">
                  {item().label}
                </Label>
              </View>
            )}
          </Each>
        </View>
        <Label variant="caption" tone="faint" mono>
          {maxLabel()}
        </Label>
      </View>

      {/* Stacked bars plot anchored to baseline */}
      <View
        style={{
          ...row,
          height: chartPlotHeight,
          alignItems: "flex-end",
          gap: barGap(),
          borderBottomWidth: 1,
          borderColor: c().border,
          paddingTop: space[8],
        }}
      >
        <Each of={[...props.series]} key={(p) => p.day}>
          {(point) => {
            const segs = (): StackSegment[] =>
              segmentsOf(point(), props.metric, props.includeCacheReads);
            const total = (): number => metricValueOf(point(), props.metric);
            const ceil = (): number => Math.max(maxVal(), 1e-9);
            const dimmed = (): boolean =>
              props.selectedDay !== null && props.selectedDay !== point().day;
            const totalPx = (): number => {
              const v = total();
              if (v <= 0) {
                return 0;
              }
              const usable = chartPlotHeight - space[16];
              return Math.max(
                chartMinSegment,
                Math.round((v / ceil()) * usable),
              );
            };
            // Render stacked segments from top to bottom inside a flex-end column so the
            // bottommost segment sits flat on the baseline and the topmost gets top rounding.
            const stacked = (): {
              height: number;
              isTop: boolean;
              key: string;
              value: number;
              colorKey:
                | "chartInput"
                | "chartOutput"
                | "chartCacheWrite"
                | "chartCacheRead";
            }[] => {
              const list = segs();
              const sum = list.reduce((acc, s) => acc + s.value, 0);
              if (sum <= 0 || totalPx() <= 0) {
                return [];
              }
              const gapTotal = Math.max(0, list.length - 1) * space[2];
              const avail = Math.max(chartMinSegment, totalPx() - gapTotal);
              const heights = list.map((s) =>
                Math.max(space[2], Math.round((s.value / sum) * avail)),
              );
              // Reverse so index 0 renders at the top of the bar and last sits on baseline.
              return list
                .map((s, idx) => ({
                  ...s,
                  height: heights[idx]!,
                  isTop: idx === list.length - 1,
                }))
                .reverse();
            };
            const showUnpricedPip = (): boolean =>
              props.metric === "cost" && point().unpriced > 0;
            return (
              <View
                role="button"
                accessibilityLabel={point().day}
                accessibilityState={{ selected: point().selected }}
                tooltip={
                  <HintBox
                    lines={tooltipLinesOf(point(), props.includeCacheReads)}
                  />
                }
                onPress={() =>
                  props.onSelectDay(point().selected ? null : point().day)
                }
                hoverStyle={{ backgroundColor: c().selectedSoft }}
                style={{
                  flex: 1,
                  height: "100%",
                  justifyContent: "flex-end",
                  alignItems: "center",
                  paddingHorizontal: space[1],
                  backgroundColor: point().selected
                    ? c().selected
                    : "transparent",
                  borderBottomWidth: point().selected ? border.thick : 0,
                  borderBottomColor: point().selected ? c().ink : "transparent",
                  opacity: dimmed() ? opacity.muted : 1,
                  cursor: "pointer",
                  ...hoverFade(),
                }}
              >
                <If when={showUnpricedPip()}>
                  <View
                    style={{
                      width: unpricedPipSize,
                      height: unpricedPipSize,
                      borderRadius: corner(skin(), "pill"),
                      backgroundColor: c().warning,
                      marginBottom: space[2],
                    }}
                  />
                </If>
                <View
                  style={{
                    width: "100%",
                    maxWidth: chartMaxBarWidth,
                    gap: space[2],
                    alignItems: "stretch",
                  }}
                >
                  <Each of={stacked()} key={(s) => s.key}>
                    {(seg) => (
                      <View
                        style={{
                          height: seg().height,
                          backgroundColor: c()[seg().colorKey],
                          borderTopLeftRadius: seg().isTop
                            ? corner(skin(), "sm")
                            : 0,
                          borderTopRightRadius: seg().isTop
                            ? corner(skin(), "sm")
                            : 0,
                        }}
                      />
                    )}
                  </Each>
                </View>
              </View>
            );
          }}
        </Each>
      </View>

      {/* Sparse X-axis tick row */}
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          alignItems: "center",
          gap: space[4],
        }}
      >
        <Each
          of={props.series
            .map((p, index) => ({ day: p.day, index, selected: p.selected }))
            .filter((entry) => ticks().has(entry.index))}
          key={(entry) => entry.day}
        >
          {(entry) => (
            <Label
              variant="caption"
              tone={entry().selected ? "ink" : "faint"}
              weight={entry().selected ? weight.strong : weight.regular}
              mono
            >
              {shortDayLabel(entry().day)}
            </Label>
          )}
        </Each>
      </View>
    </View>
  );
}
